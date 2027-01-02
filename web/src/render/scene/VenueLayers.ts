import * as THREE from 'three';
import type { CameraMode } from '@/contracts';

// The lowest rigging sits above 8.4 m. Match the native camera's clearance margin.
const OVERHEAD_LAYER = 1;
const OVERHEAD_CUTOFF_M = 7.5;
const STUDIO_LAYER = 2;
const SHELL_LAYER = 3;
const LAYER_START = { Bowl: 4, Sideline: 12, Radar: 20 };
// Own only the assigned channels. Leave the field and other camera filters intact.
const VENUE_MASK = (1 << OVERHEAD_LAYER) | (1 << STUDIO_LAYER) | (1 << SHELL_LAYER) |
  (0xff << LAYER_START.Bowl) | (0x55 << LAYER_START.Sideline) | (0x11 << LAYER_START.Radar);
const forward = new THREE.Vector3();
// Counterclockwise in X/Z, starting at the +X end. Each plane follows the inner edge.
const BOWL_PLANES = [
  [1, 0, 24.5], [1, 1, 34.5], [0, 1, 16.5], [-1, 1, 34.5],
  [-1, 0, 24.5], [-1, -1, 34.5], [0, -1, 16.5], [1, -1, 34.5],
] as const;

/** Quantization and multi-material export can introduce anonymous mesh children. */
export function assignVenueLayers(root: THREE.Object3D): void {
  root.traverse(node => {
    if (node.name.startsWith('Venue_Overhead_')) {
      node.traverse(child => child.layers.set(OVERHEAD_LAYER));
      return;
    }
    const sector = /^Venue_(Bowl|Sideline|Radar)_([0-7])$/.exec(node.name);
    if (sector) {
      const layer = LAYER_START[sector[1] as keyof typeof LAYER_START] + Number(sector[2]);
      node.traverse(child => child.layers.set(layer));
      return;
    }
    // The original studio batches both stands into one mesh, and both walls with the roof.
    if (node.name === 'Studio') {
      node.traverse(child => {
        const material = (child as THREE.Mesh).material;
        const name = Array.isArray(material) ? undefined : material?.name;
        const shell = name === 'Venue interior black' || name === 'Venue roof structure';
        child.layers.set(shell ? SHELL_LAYER : STUDIO_LAYER);
      });
    }
  });
}

function setVisible(layers: THREE.Layers, channel: number, visible: boolean): void {
  if (visible) layers.enable(channel);
  else layers.disable(channel);
}

/** Each camera selects its own layers. A simultaneous industrial pass shares the same scene. */
export function selectVenueLayers(camera: THREE.Camera, mode?: CameraMode): void {
  const { layers } = camera;
  if (mode === 5) {
    layers.mask |= VENUE_MASK;
    return;
  }
  const { x, y, z } = camera.position;
  setVisible(layers, OVERHEAD_LAYER, y < OVERHEAD_CUTOFF_M);
  // Sightline from the kickboard bottom (7.8, -0.25) past the back row and balcony rail.
  const behindStands = Math.abs(z) >= 10.15 && y + 0.25 < 0.52 * (Math.abs(z) - 7.8);
  setVisible(layers, STUDIO_LAYER, !behindStands);
  setVisible(layers, SHELL_LAYER, !behindStands && Math.abs(x) <= 25 && Math.abs(z) <= 22 && y <= 25);
  for (let i = 0; i < BOWL_PLANES.length; i++) {
    const [nx, nz, distance] = BOWL_PLANES[i];
    setVisible(layers, LAYER_START.Bowl + i, nx * x + nz * z < distance);
  }
  // Preserve the far side. Each slope runs from the near playing edge to the top of its obstruction.
  setVisible(layers, LAYER_START.Sideline, x < 16.30 || y >= 1.50 * (x - 14));
  setVisible(layers, LAYER_START.Sideline + 4, -x < 16.30 || y >= 1.50 * (-x - 14));
  setVisible(layers, LAYER_START.Sideline + 2, z < 11.1 || y >= 0.88 * (z - 7.5));
  setVisible(layers, LAYER_START.Sideline + 6, -z < 9.2 || y >= 1.64 * (-z - 7.5));
  // A low, close side view may inspect the stairway. Panned broadcast cameras need full clearance.
  const inspection = y < OVERHEAD_CUTOFF_M && Math.abs(z) <= 7.5 && Math.abs(x) <= 20;
  const forwardX = camera.getWorldDirection(forward).x;
  setVisible(layers, LAYER_START.Radar, x < 14.41 || y >= 8.60 * (x - 14) || (inspection && forwardX >= -0.35));
  setVisible(layers, LAYER_START.Radar + 4, -x < 14.41 || y >= 8.60 * (-x - 14) || (inspection && forwardX <= 0.35));
}
