import * as THREE from 'three';
import type { CameraImagingPreset } from '@/contracts';
import {
  PHOSPHOR_HALO_RADIUS, PHOSPHOR_MIN_DWELL, PHOSPHOR_TRAIL_PEAK, SENSOR_TRAIL_PEAK, type ProjectileMesh,
} from './ProjectileAppearance';

// Match CameraProfile::exposure. Extra gain at the 30 ms cap affects brightness only.
export const MAX_SHUTTER_SEC = .030;
export function shutterSeconds(imaging?: CameraImagingPreset): number {
  if (imaging && (imaging.autoExposure === false || imaging.ispProfile === 'hikvision-low-exp')) {
    return THREE.MathUtils.clamp(imaging.exposureMs ?? 2, .1, 30) * .001;
  }
  return Math.min(MAX_SHUTTER_SEC, .01 * Math.pow(2, imaging?.exposureEv ?? 0));
}

const axis = new THREE.Vector3();
const relative = new THREE.Vector3();
const head = new THREE.Vector3();
const direction = new THREE.Vector3();
const motion = new THREE.Vector3();
const scale = new THREE.Vector3();
const side = new THREE.Vector3();
const normal = new THREE.Vector3();
const transform = new THREE.Matrix4();
const tint = new THREE.Color();

// Position, unit velocity, tint, speed, unobstructed travel, radius, phosphor flag.
const STRIDE = 13;

/** Keep the same flight segment for both cameras without advancing projectile tracking twice. */
export class ProjectileExposure {
  private readonly rows: Float32Array;
  private readonly uv: THREE.InstancedBufferAttribute;
  count = 0;

  constructor(private readonly mesh: ProjectileMesh) {
    this.rows = new Float32Array(mesh.count * STRIDE);
    this.uv = new THREE.InstancedBufferAttribute(new Float32Array(mesh.count * 2), 2);
    this.uv.setUsage(THREE.DynamicDrawUsage);
    mesh.geometry.setAttribute('uv1', this.uv);
  }

  append(position: THREE.Vector3, dir: THREE.Vector3, color: THREE.Color, speed: number,
         travel: number, radius: number, luminous: boolean): void {
    if (travel <= 1e-4 || this.count >= this.mesh.count) return;
    const i = this.count++ * STRIDE;
    position.toArray(this.rows, i);
    dir.toArray(this.rows, i + 3);
    color.toArray(this.rows, i + 6);
    this.rows[i + 9] = speed;
    this.rows[i + 10] = travel;
    this.rows[i + 11] = radius;
    this.rows[i + 12] = Number(luminous);
  }

  expose(eye: THREE.Vector3, shutter: number, display: boolean, camera?: THREE.PerspectiveCamera): number {
    if (!this.count) return 0;
    camera?.getWorldDirection(axis);
    let n = 0;
    for (let i = 0; i < this.count * STRIDE; i += STRIDE) {
      head.fromArray(this.rows, i);
      direction.fromArray(this.rows, i + 3);
      relative.subVectors(head, eye);
      if (!camera) axis.copy(relative).normalize();
      const radius = this.rows[i + 11];
      const depth = relative.dot(axis);
      const dz = direction.dot(axis);
      let length = Math.min(this.rows[i + 9] * shutter, this.rows[i + 10]);
      if (dz > 0) length = Math.min(length, (depth - (camera?.near ?? .055)) / dz);
      if (length <= 1e-4) continue;

      // Project at head depth as in the native shaders. A center pixel sees at most
      // one ball diameter during the exposure, even when the trail covers the screen.
      const tailDepth = Math.max(1e-5, depth - length * dz);
      motion.copy(direction).multiplyScalar(depth).addScaledVector(relative, -dz);
      const projected = motion.length() * length / tailDepth;
      if (camera && projected <= 1e-6) continue;
      const dwell = Math.min(1, 2 * radius / Math.max(projected, 1e-6));
      const luminous = this.rows[i + 12] === 1;
      const glow = display && luminous;
      const exposure = glow ? Math.max(PHOSPHOR_MIN_DWELL, dwell) : luminous ? dwell : dwell * .5;
      this.uv.setXY(n, .25 + .5 * exposure, .5);
      // Project both shutter endpoints at head depth. Face the strip toward
      // the lens so its radial profile does not rotate with the shot.
      if (camera) motion.normalize();
      else motion.copy(direction);
      side.crossVectors(axis, motion);
      if (side.lengthSq() < 1e-12) {
        // A head-on segment without a projection camera still needs a valid basis.
        if (Math.abs(motion.x) < .9) side.set(1, 0, 0);
        else side.set(0, 1, 0);
        side.cross(motion);
      }
      side.normalize();
      normal.crossVectors(side, motion);
      scale.set(radius * (glow ? PHOSPHOR_HALO_RADIUS : 1), camera ? projected : length, radius);
      this.mesh.setMatrixAt(n, transform.makeBasis(side, motion, normal).scale(scale).setPosition(head));
      tint.fromArray(this.rows, i + 6);
      if (luminous) {
        if (glow) {
          tint.r += (tint.g - tint.r) * .08;
          tint.b += (tint.g - tint.b) * .08;
        }
        tint.multiplyScalar(glow ? PHOSPHOR_TRAIL_PEAK : SENSOR_TRAIL_PEAK);
      }
      this.mesh.setColorAt(n, tint);
      ++n;
    }
    return n;
  }
}
