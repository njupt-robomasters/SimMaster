import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import type { RobotArmorMountJson } from '@/contracts/Armor';
import type { AssetModelLoader } from './AssetModelLoader';
import { MUJOCO_TO_THREE_BASIS } from './CoordinateTransform';

export const ARMOR_ROLE = { robot: 21, base: 22, outpost: 23 } as const;
export const ARMOR_PEAK = 6.8;
const RED = new THREE.Color(1, 0.012, 0.003);
const BLUE = new THREE.Color(0.006, 0.085, 1);
const TILES: readonly (number | string)[] = [1, 3, 4, 7, 'base', 'outpost'];
const UNIT_SCALE = new THREE.Vector3(1, 1, 1);

export function loadArmorAtlas(loader: AssetModelLoader, anisotropy: number): Promise<THREE.Texture> {
  return loader.loadTexture('robots/shared/armor-matrix.png', {
    srgb: false, preserveFormat: true, flipY: false, anisotropy,
    minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: true,
  });
}

// Bake the tile into the tiny front mesh so every screen samples the same immutable GPU texture.
// The GLB's V axis and PNG both start at the top; dequantize via getX/getY before scaling.
function selectTile(source: THREE.BufferGeometry, target: THREE.BufferGeometry, tile: number): void {
  const local = source.getAttribute('uv');
  const uv = target.getAttribute('uv');
  const column = tile % 3;
  const row = Math.floor(tile / 3);
  for (let i = 0; i < local.count; i++) {
    uv.setXY(i, (column + local.getX(i)) / 3, (row + local.getY(i)) / 2);
  }
  uv.needsUpdate = true;
}

function cloneScreenGeometry(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.clone();
  const count = source.getAttribute('uv').count;
  geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  return geometry;
}

export function bakePropArmorUvs(mesh: THREE.Mesh, role: number): THREE.BufferGeometry {
  const geometry = cloneScreenGeometry(mesh.geometry);
  selectTile(mesh.geometry, geometry, TILES.indexOf(role === ARMOR_ROLE.base ? 'base' : 'outpost'));
  mesh.geometry = geometry;
  return geometry;
}

export function configureArmorScreen(material: THREE.MeshStandardMaterial, atlas: THREE.Texture): void {
  material.color.setRGB(0.005, 0.006, 0.009);
  material.metalness = 0;
  material.roughness = 0.9;
  material.envMapIntensity = 0.08;
  material.map = material.roughnessMap = material.metalnessMap = material.normalMap = null;
  material.emissiveMap = atlas;
  material.emissive.setScalar(0);
  material.emissiveIntensity = 0;
  material.side = THREE.FrontSide;
  material.needsUpdate = true;
}

function illuminate(material: THREE.MeshStandardMaterial, team: 'red' | 'blue', on: boolean): void {
  if (on) material.emissive.copy(team === 'red' ? RED : BLUE);
  else material.emissive.setScalar(0);
  material.emissiveIntensity = on ? ARMOR_PEAK : 0;
}

export function updatePropArmor(
  material: THREE.MeshStandardMaterial, role: number, side: 0 | 1, props: RenderPropState,
): void {
  if (role === ARMOR_ROLE.outpost) {
    const owner = side === 0 ? props.redOutpostOwner : props.blueOutpostOwner;
    const hp = side === 0 ? props.redOutpostHp : props.blueOutpostHp;
    illuminate(material, owner, hp > 0);
  } else {
    const hp = side === 0 ? props.redBaseHp : props.blueBaseHp;
    illuminate(material, side === 0 ? 'red' : 'blue', hp > 0);
  }
}

export interface ArmorModule {
  template: THREE.Object3D;
  screen: THREE.BufferGeometry;
  atlas: THREE.Texture;
}

export async function loadArmorModule(loader: AssetModelLoader, anisotropy: number): Promise<ArmorModule> {
  const [{ scene }, atlas] = await Promise.all([
    loader.loadGlb('robots/shared/armor-module.glb'), loadArmorAtlas(loader, anisotropy),
  ]);
  let screen: THREE.BufferGeometry | undefined;
  scene.traverse(obj => {
    if (obj instanceof THREE.Mesh && obj.material.name === 'armor_screen') screen = obj.geometry;
  });
  if (!screen?.hasAttribute('uv')) throw new Error('Missing armor_screen or its planar UVs');
  return { template: scene, atlas, screen };
}

export interface RobotArmorDisplay {
  body: THREE.MeshStandardMaterial;
  screen: THREE.MeshStandardMaterial;
  source: THREE.BufferGeometry;
  geometry: THREE.BufferGeometry;
  tile: number;
}

export function mountRobotArmor(
  module: ArmorModule, mounts: readonly RobotArmorMountJson[], nodes: Map<string, THREE.Object3D>,
): RobotArmorDisplay {
  // The STEP shell has no texture coordinates. Its bevels carry the anodized highlights.
  const body = new THREE.MeshStandardMaterial({
    name: 'armor_body', color: new THREE.Color(0.036, 0.042, 0.050),
    metalness: 0.78, roughness: 0.34, envMapIntensity: 0.32,
  });
  const screen = new THREE.MeshStandardMaterial({ name: 'armor_screen' });
  screen.userData.lightRole = ARMOR_ROLE.robot;
  configureArmorScreen(screen, module.atlas);
  const geometry = cloneScreenGeometry(module.screen);
  for (const mount of mounts) {
    const parent = nodes.get(mount.parentLink)!;
    const center = new THREE.Vector3(...mount.localPosMj).applyMatrix3(MUJOCO_TO_THREE_BASIS);
    const normal = new THREE.Vector3(...mount.outwardNormalMj).applyMatrix3(MUJOCO_TO_THREE_BASIS).normalize();
    const right = new THREE.Vector3(0, 1, 0).cross(normal);
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
    right.normalize();
    const up = new THREE.Vector3().crossVectors(normal, right).normalize();
    const frame = new THREE.Group();
    frame.name = 'Armor_' + mount.id;
    frame.matrixAutoUpdate = false;
    frame.matrix.makeBasis(right, up, normal).setPosition(center);
    // A quantized GLB can fold the mesh's decode translation/scale into the root link.
    // The declared mounting coordinates are metres in the rigid MJCF body frame.
    if (!parent.scale.equals(UNIT_SCALE)) {
      parent.updateMatrix();
      frame.matrix.premultiply(parent.matrix.clone().invert());
    }
    const instance = module.template.clone(true);
    instance.traverse(obj => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = obj.receiveShadow = true;
      if (obj.geometry === module.screen) {
        obj.material = screen;
        obj.geometry = geometry;
      } else {
        obj.material = body;
      }
    });
    frame.add(instance);
    parent.add(frame);
  }
  return { body, screen, source: module.screen, geometry, tile: -1 };
}

export function updateRobotArmor(
  display: RobotArmorDisplay, armorNumber: number, team: 'red' | 'blue', on: boolean,
): void {
  const tile = TILES.indexOf(armorNumber);
  if (tile >= 0 && display.tile !== tile) {
    selectTile(display.source, display.geometry, tile);
    display.tile = tile;
  }
  illuminate(display.screen, team, on && tile >= 0);
}
