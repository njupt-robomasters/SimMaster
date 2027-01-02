import * as THREE from 'three';
import type { SpeedMonitorMount } from './RobotLights';
import type { RobotArmorMountJson } from '@/contracts/Armor';
import { isRobotBodyPath, isRobotProfileId, type RobotBodyPaths } from '@/contracts/RobotAssetPaths';
import { loadArmorModule, type ArmorModule } from '../ArmorDisplay';
import type { AssetModelLoader } from '../AssetModelLoader';
import { MUJOCO_TO_THREE_BASIS, mujocoPosToThree } from '../CoordinateTransform';

type Triple = [number, number, number];

interface RearLedMount {
  mountLink: string;
  localPose?: { xyz: Triple; rpyDeg?: Triple };
  localPosMm?: Triple;
  inverted?: boolean;
  tilt?: number;
  clearanceM?: number;
}

interface RobotManifestJson extends RobotBodyPaths {
  profileId: string;
  standingPose?: {
    baseHeightM?: number;
    bodyHeightM?: number;
    collisionRadiusM?: number;
    collisionHeightM?: number;
    jointAnglesRad?: Record<string, number>;
  };
  joints?: {
    gimbalYaw?: { link?: string; joint?: string };
    gimbalPitch?: { link?: string; joint?: string };
  };
  mounts?: {
    armor?: RobotArmorMountJson[];
    fpv?: { mountLink?: string };
    rearLed?: RearLedMount;
    muzzle?: SpeedMonitorMount;
    speedMonitor?: SpeedMonitorMount;
  };
}

interface RobotLinkBinding {
  joint: string;
  axis: [number, number, number];
  scale: number;
  slide: boolean;
  rest: number;
}

interface RobotMaterialsJson {
  profileId?: string;
  materials?: Record<string, { partId: string; materialGroup: string }>;
  links?: Record<string, RobotLinkBinding>;
}

export interface LoadedRobotProfile {
  profileId: string;
  manifest: RobotManifestJson;
  armorModule?: ArmorModule;
  materialsCfg: RobotMaterialsJson;
  xmlPivotsThree: Map<string, THREE.Vector3>;
  templateRoot: THREE.Object3D;
  ownedGeometries: THREE.BufferGeometry[];
  baseHeightM: number;
  bodyHeightM: number;
  roofHeightM: number;
  collisionRadiusM: number;
  rearLedInverted: boolean;
  healthBarUvReversed: boolean;
  gimbalYawJointName: string | null;
  gimbalPitchJointName: string | null;
  fpvMountLinkName: string | null;
}

export function robotMaterialGroup(config: RobotMaterialsJson, name: string): string {
  if (name === 'health_bar' || name === 'aux_led' || name === 'led_housing') return name;
  const assigned = config.materials?.[name]?.materialGroup;
  if (assigned !== undefined && assigned !== null) return assigned;
  const dot = name.lastIndexOf('.');
  if (dot >= 0 && dot + 1 < name.length) {
    return name.slice(dot + 1);
  }
  return '';
}

/**
 * Verifies that an existing `health_bar` mesh UV channel actually covers the full `[0, 1]`
 * lateral `u` range linearly along link-local `Z` (rejecting V-only, zero, or cropped/inset UVs
 * that would truncate outer ends of the physical LI01 strip).
 */
function hasFullSpanHealthBarUvs(geo: THREE.BufferGeometry): boolean {
  const posAttr = geo.getAttribute('position');
  const uvAttr = geo.getAttribute('uv');
  if (!posAttr || !uvAttr || posAttr.count < 2 || uvAttr.count !== posAttr.count) return false;

  let minU = Infinity;
  let maxU = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let uAtMinZ = 0;
  let uAtMaxZ = 0;

  for (let i = 0; i < posAttr.count; i++) {
    const u = uvAttr.getX(i);
    const z = posAttr.getZ(i);
    if (!Number.isFinite(u) || !Number.isFinite(z)) return false;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (z < minZ) {
      minZ = z;
      uAtMinZ = u;
    }
    if (z > maxZ) {
      maxZ = z;
      uAtMaxZ = u;
    }
  }

  if (maxZ - minZ <= 1e-5) return false;
  if (minU > 0.02 || maxU < 0.98 || maxU - minU < 0.96) return false;
  if (Math.abs(uAtMaxZ - uAtMinZ) < 0.85) return false;
  return true;
}

/**
 * Synthesize canonical full-span `[0, 1]` `TEXCOORD_0` UVs on UV-less, zero-UV, or cropped-UV
 * `health_bar` meshes from vertex local Z span (`u = (z - minZ) / (maxZ - minZ)`, `v = 0.5`),
 * matching `backend/render/assets/resident.cpp:222` & `props.hlsli:260` 1:1.
 */
function synthesizeHealthBarUvs(mesh: THREE.Mesh, ownedGeometries: THREE.BufferGeometry[]): void {
  const geo = mesh.geometry;
  if (!geo || hasFullSpanHealthBarUvs(geo)) return;
  const posAttr = geo.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return;

  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const z = posAttr.getZ(i);
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const span = Math.max(1e-5, maxZ - minZ);
  const cloned = geo.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    uvs[i * 2] = THREE.MathUtils.clamp((posAttr.getZ(i) - minZ) / span, 0, 1);
    uvs[i * 2 + 1] = 0.5;
  }
  cloned.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = cloned;
  ownedGeometries.push(cloned);
}

/**
 * Detect whether an existing `health_bar` mesh maps `u` inversely along link-local `Z`
 * (e.g. inverted LI01 mounting where `u=1` at `-Z` and `u=0` at `+Z`).
 */
function detectHealthBarUvReversed(mesh: THREE.Mesh): boolean | null {
  const geo = mesh.geometry;
  if (!geo) return null;
  const posAttr = geo.getAttribute('position');
  const uvAttr = geo.getAttribute('uv');
  if (!posAttr || !uvAttr || posAttr.count < 2) return null;

  let minZ = Infinity;
  let maxZ = -Infinity;
  let uAtMinZ = 0;
  let uAtMaxZ = 1;
  for (let i = 0; i < posAttr.count; i++) {
    const z = posAttr.getZ(i);
    if (z < minZ) {
      minZ = z;
      uAtMinZ = uvAttr.getX(i);
    }
    if (z > maxZ) {
      maxZ = z;
      uAtMaxZ = uvAttr.getX(i);
    }
  }
  if (maxZ - minZ <= 1e-5 || Math.abs(uAtMaxZ - uAtMinZ) <= 0.1) return null;
  return uAtMaxZ < uAtMinZ;
}

function parseRobotXmlBodyPivots(xml: string): Map<string, THREE.Vector3> {
  const pivots = new Map<string, THREE.Vector3>();
  const bodyRe = /<body\b([^>]*?)>/g;
  let match: RegExpExecArray | null;
  while ((match = bodyRe.exec(xml)) !== null) {
    const attrs = match[1];
    const nameMatch = /\bname\s*=\s*["']([^"']+)["']/.exec(attrs);
    const posMatch = /\bpos\s*=\s*["']([^"']+)["']/.exec(attrs);
    if (!nameMatch || !posMatch) continue;
    const nums = posMatch[1].trim().split(/\s+/).map(Number);
    if (nums.length === 3 && nums.every(Number.isFinite)) {
      pivots.set(
        nameMatch[1],
        mujocoPosToThree({ x: nums[0], y: nums[1], z: nums[2] }),
      );
    }
  }
  return pivots;
}

// The shared GLB axes are screen right, up and out. Pose axes are MJCF X forward,
// Y lateral, Z up. The origin is the main diffuser centre, before clearance.
function mountRearLed(parent: THREE.Object3D, template: THREE.Object3D, mount: RearLedMount, pivot?: THREE.Vector3) {
  const frame = new THREE.Group();
  frame.name = 'RearLed';
  const pose = mount.localPose;
  const center = new THREE.Vector3();
  if (pose) center.fromArray(pose.xyz);
  else if (mount.localPosMm) center.fromArray(mount.localPosMm).multiplyScalar(.001);
  else throw new Error('Missing rear LED position');
  const [roll, pitch, yaw] = pose
    ? (pose.rpyDeg ?? [0, 0, 0]).map(THREE.MathUtils.degToRad)
    : [0, -Math.atan(mount.tilt ?? 0), Math.PI];
  const rotation = new THREE.Euler(roll + (mount.inverted ? Math.PI : 0), pitch, yaw, 'ZYX');
  const axis = (x: number, y: number, z: number) =>
    new THREE.Vector3(x, y, z).applyEuler(rotation).applyMatrix3(MUJOCO_TO_THREE_BASIS);
  const normal = axis(1, 0, 0);
  center.applyMatrix3(MUJOCO_TO_THREE_BASIS).addScaledVector(normal, mount.clearanceM ?? 0);
  frame.matrixAutoUpdate = false;
  frame.matrix.makeBasis(axis(0, 1, 0), axis(0, 0, 1), normal).setPosition(center);
  // A named quantized mesh node can combine a joint pivot with its decode transform.
  if (!parent.scale.equals(new THREE.Vector3(1, 1, 1))) {
    parent.updateMatrix();
    const decode = parent.matrix.clone();
    if (pivot) decode.setPosition(parent.position.clone().sub(pivot));
    frame.matrix.premultiply(decode.invert());
  }
  frame.add(template.clone(true));
  parent.add(frame);
}

// Both shared modules remain owned by the shared loader across package revisions.
export async function readRobotProfile(
  shared: AssetModelLoader, maxAnisotropy: number, profileId: string,
  loader: AssetModelLoader, signal: AbortSignal, onDecode: () => void,
): Promise<LoadedRobotProfile | null> {
  if (!isRobotProfileId(profileId)) throw new Error('Invalid robot profileId.');
  const baseDir = `robots/${profileId}`;
  const manifest = await loader.loadJson<RobotManifestJson>(`${baseDir}/robot.json`);
  if (signal.aborted) return null;
  if (manifest.profileId !== profileId ||
      ![manifest.materialsPath, manifest.visualPath, manifest.physicsPath].every(isRobotBodyPath)) {
    throw new Error(`Invalid robot.json body paths for '${profileId}'.`);
  }

  const rear = manifest.mounts?.rearLed;
  const [materialsCfg, gltf, xmlText, armorModule, rearModule] = await Promise.all([
    loader.loadJson<RobotMaterialsJson>(`${baseDir}/${manifest.materialsPath}`),
    loader.loadGlb(`${baseDir}/${manifest.visualPath}`, onDecode),
    loader.loadText(`${baseDir}/${manifest.physicsPath}`),
    manifest.mounts?.armor?.length ? loadArmorModule(shared, maxAnisotropy) : undefined,
    rear?.localPose || rear?.localPosMm ? shared.loadGlb('robots/shared/rear-led.glb') : undefined,
  ]);
  if (signal.aborted) return null;

  if (!xmlText.trim()) throw new Error(`Empty robot XML for '${profileId}'.`);
  const xmlPivotsThree = parseRobotXmlBodyPivots(xmlText);
  const templateRoot = gltf.scene.clone(true);
  for (const mount of manifest.mounts?.armor ?? []) {
    if (!templateRoot.getObjectByName(mount.parentLink)) {
      throw new Error('Missing armor parent link: ' + mount.parentLink);
    }
  }
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const rearLedInverted = Boolean(manifest.mounts?.rearLed?.inverted);
  let detectedHealthUvReversed: boolean | null = null;

  // Only the dynamic health strip requires generated UVs.
  templateRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    obj.castShadow = true;
    obj.receiveShadow = true;

    const firstMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    if (!firstMat) return;
    const group = robotMaterialGroup(materialsCfg, firstMat.name);
    if (group === 'health_bar') {
      synthesizeHealthBarUvs(obj, ownedGeometries);
      const detected = detectHealthBarUvReversed(obj);
      if (detected !== null) {
        detectedHealthUvReversed = detected;
      }
    }
  });

  if (rear && rearModule) {
    const parent = templateRoot.getObjectByName(rear.mountLink);
    if (!parent) throw new Error('Missing rear LED parent link: ' + rear.mountLink);
    mountRearLed(parent, rearModule.scene, rear, xmlPivotsThree.get(rear.mountLink));
    detectedHealthUvReversed = rearLedInverted;
  }
  templateRoot.updateMatrixWorld(true);

  const bodyHeightM = manifest.standingPose?.bodyHeightM ?? 0.56;
  const baseHeightM =
    typeof manifest.standingPose?.baseHeightM === 'number' &&
    Number.isFinite(manifest.standingPose.baseHeightM)
      ? manifest.standingPose.baseHeightM
      : 0;
  const roofHeightM = Math.max(0.15, bodyHeightM - baseHeightM);
  const collisionRadiusM =
    typeof manifest.standingPose?.collisionRadiusM === 'number' &&
    Number.isFinite(manifest.standingPose.collisionRadiusM) &&
    manifest.standingPose.collisionRadiusM > 0.05
      ? manifest.standingPose.collisionRadiusM
      : 0.3;

  return {
    profileId,
    manifest,
    armorModule,
    materialsCfg,
    xmlPivotsThree,
    templateRoot,
    ownedGeometries,
    baseHeightM,
    bodyHeightM,
    roofHeightM,
    collisionRadiusM,
    rearLedInverted,
    healthBarUvReversed: detectedHealthUvReversed ?? rearLedInverted,
    gimbalYawJointName: manifest.joints?.gimbalYaw?.joint ?? null,
    gimbalPitchJointName: manifest.joints?.gimbalPitch?.joint ?? null,
    fpvMountLinkName: manifest.mounts?.fpv?.mountLink ?? null,
  };
}
