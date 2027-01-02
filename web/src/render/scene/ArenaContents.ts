import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import type { EnergyRunePatterns } from '../ArenaPropMaterials';
import type { PropBundle } from './ArenaAssets';
import { ArenaProps } from './ArenaProps';
import type { ArenaSurfaces } from './ArenaSurfaces';

const MAX_VERTEX_SCAN_FOR_FALLBACK_BOUNDS = 4096;

export interface ArenaFieldBounds {
  halfW: number;
  halfD: number;
  centerX: number;
  centerZ: number;
}

/**
 * Compute arena world-space XZ half extents and center in O(meshes) directly from glTF accessor
 * `geometry.boundingBox` / `geometry.boundingSphere` metadata, eliminating the 1.42M-vertex
 * main-thread JS scan caused by `new THREE.Box3().setFromObject(fieldClone)`.
 * Falls back to `computeBoundingBox()` ONLY for tiny synthetic/procedural meshes (`<= 4096` verts).
 */
export function computeFieldHalfExtents(
  fieldRoot: THREE.Object3D,
): ArenaFieldBounds | null {
  fieldRoot.updateMatrixWorld(true);
  const unionBox = new THREE.Box3();
  const scratchBox = new THREE.Box3();
  let hasAnyBounds = false;

  fieldRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const geo = obj.geometry as THREE.BufferGeometry | undefined;
    if (!geo) return;

    if (geo.boundingBox && !geo.boundingBox.isEmpty()) {
      scratchBox.copy(geo.boundingBox).applyMatrix4(obj.matrixWorld);
      unionBox.union(scratchBox);
      hasAnyBounds = true;
      return;
    }

    if (
      geo.boundingSphere &&
      Number.isFinite(geo.boundingSphere.radius) &&
      geo.boundingSphere.radius > 0
    ) {
      geo.boundingSphere.getBoundingBox(scratchBox);
      scratchBox.applyMatrix4(obj.matrixWorld);
      unionBox.union(scratchBox);
      hasAnyBounds = true;
      return;
    }

    const posAttr = geo.getAttribute('position');
    if (posAttr && posAttr.count > 0 && posAttr.count <= MAX_VERTEX_SCAN_FOR_FALLBACK_BOUNDS) {
      geo.computeBoundingBox();
      if (geo.boundingBox && !geo.boundingBox.isEmpty()) {
        scratchBox.copy(geo.boundingBox).applyMatrix4(obj.matrixWorld);
        unionBox.union(scratchBox);
        hasAnyBounds = true;
      }
    }
  });

  if (!hasAnyBounds || unionBox.isEmpty()) return null;
  return {
    halfW: Math.max(4, (unionBox.max.x - unionBox.min.x) * 0.5),
    halfD: Math.max(4, (unionBox.max.z - unionBox.min.z) * 0.5),
    centerX: (unionBox.min.x + unionBox.max.x) * 0.5,
    centerZ: (unionBox.min.z + unionBox.max.z) * 0.5,
  };
}

// Scene roots are stable for the lifetime of the renderer. Park just their
// children, keeping the live prop state, bounds and owned materials together.
export class ArenaContents {
  private arenaChildren: THREE.Object3D[] = [];
  private propsChildren: THREE.Object3D[] = [];
  private props: ArenaProps | null = null;

  constructor(
    readonly arenaId: string,
    readonly arenaDir: string,
    readonly surfaces: ArenaSurfaces,
    readonly bounds: ArenaFieldBounds,
  ) {}

  mountProps(propsGroup: THREE.Group, bundle: PropBundle): void {
    this.props = new ArenaProps(propsGroup, this.surfaces, bundle);
  }

  update(props: RenderPropState, timestampMs: number, patterns: EnergyRunePatterns | null): void {
    this.props?.update(props, timestampMs, patterns);
  }

  park(arenaGroup: THREE.Group, propsGroup: THREE.Group): void {
    this.arenaChildren = arenaGroup.children.slice();
    arenaGroup.clear();
    this.propsChildren = propsGroup.children.slice();
    propsGroup.clear();
  }

  restore(arenaGroup: THREE.Group, propsGroup: THREE.Group): void {
    for (const child of this.arenaChildren) arenaGroup.add(child);
    for (const child of this.propsChildren) propsGroup.add(child);
    this.arenaChildren.length = 0;
    this.propsChildren.length = 0;
  }

  dispose(): void {
    this.arenaChildren.length = 0;
    this.propsChildren.length = 0;
    this.props = null;
    this.surfaces.dispose();
  }
}
