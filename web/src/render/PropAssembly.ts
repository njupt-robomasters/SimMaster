import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import { mjcfWxyzQuatToThree, mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';

export const PROP_TRANSFORM_COUNT = 49;
export const PROP_GROUP_OUTPOST_RED_ROTOR = 8;
export const PROP_GROUP_OUTPOST_BLUE_ROTOR = 9;
export const PROP_GROUP_CROWN_RED = 22;
export const PROP_GROUP_CROWN_BLUE = 23;
export const PROP_GROUP_OUTPOST_RED_FOOT = 27;
export const PROP_GROUP_OUTPOST_BLUE_FOOT = 28;

export const BASE_MAX_HP_REF = 5000;
export const OUTPOST_MAX_HP_REF = 1000;
export const BASE_CORE_Y_MIN = 0.7096;
export const BASE_CORE_Y_SPAN = 0.299;

export type PropJointChannel =
  | 'energy'
  | 'base'
  | 'crown'
  | 'door'
  | 'outpost'
  | 'turn'
  | 'shoulder'
  | 'elbow'
  | 'wrist'
  | 'yaw'
  | 'spin'
  | 'roll'
  | 'lift'
  | 'pitch';

export interface PropJointDef {
  name: string;
  channel: PropJointChannel;
  team: 0 | 1; // 0 = red, 1 = blue
  slide: boolean;
  pivot: THREE.Vector3;
  axis: THREE.Vector3;
  offset: number;
  scale: number;
}

export interface PropBodyDef {
  group: number;
  parent: number;
  rest: THREE.Matrix4;
  joints: PropJointDef[];
}

export interface PropHpColumnStrip {
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  lastBucket: number;
}

export interface PropLightTarget {
  material: THREE.MeshStandardMaterial;
  lightRole: number;
  team: 0 | 1;
  slot: number;
  joint: number;
  baseColor: THREE.Color;
  baseEmissive: THREE.Color;
  baseEmissiveIntensity: number;
  hpColumnStrip?: PropHpColumnStrip;
}

function readAttr(tag: string, key: string, fallback?: string): string {
  const re = new RegExp(`(?:^|[\\s])${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = re.exec(tag);
  if (match) {
    return match[1] ?? match[2] ?? '';
  }
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing MJCF attribute '${key}' in tag`);
}

function parseNumberList(raw: string, expectedLen: number): number[] {
  const parts = raw.trim().split(/\s+/).filter(Boolean).map(Number);
  if (parts.length !== expectedLen || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid MJCF numeric vector '${raw}' (expected length ${expectedLen})`);
  }
  return parts;
}

function classifyChannel(name: string): PropJointChannel {
  if (name === 'energy_rotor') return 'energy';
  if (name.startsWith('outpost_')) return 'outpost';
  if (name.startsWith('station_')) return 'door';
  const suffix = name.slice(name.lastIndexOf('_') + 1);
  if (name.startsWith('base_')) return suffix === 'crown' ? 'crown' : 'base';
  switch (suffix) {
    case 'turn':
    case 'shoulder':
    case 'elbow':
    case 'wrist':
    case 'yaw':
    case 'spin':
    case 'roll':
    case 'lift':
    case 'pitch':
      return suffix;
    default:
      throw new Error(`Unknown prop joint channel '${name}'`);
  }
}

const DEG_TO_RAD = Math.PI / 180;

const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3(1, 1, 1);
const _tmpMotion = new THREE.Matrix4();
const _tmpLocal = new THREE.Matrix4();
const _tmpRot = new THREE.Matrix4();
const _tmpPivotOffset = new THREE.Vector3();

// Saturated linear team & status colors matching SimRender/shaders/props.hlsli:75-77
const _tmpTeamRed = new THREE.Color(1.0, 0.005, 0.002);
const _tmpTeamBlue = new THREE.Color(0.006, 0.055, 1.0);
const _tmpGreen = new THREE.Color(0.015, 1.0, 0.025);
const _tmpWhite = new THREE.Color(1.0, 1.0, 1.0);
const _tmpOff = new THREE.Color(0.0, 0.0, 0.0);
const _tmpDiffuserDark = new THREE.Color(0.024, 0.028, 0.036);
const _tmpCoreUnlit = new THREE.Color(0.115, 0.120, 0.128);
const _tmpCrystalGlass = new THREE.Color(0.065, 0.095, 0.13);
const _tmpWorkCol = new THREE.Color();

function createPropHpColumnStrip(): PropHpColumnStrip | undefined {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 64;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;
  texture.flipY = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  return { canvas, texture, lastBucket: -1 };
}

function redrawPropHpColumnStrip(strip: PropHpColumnStrip, fraction: number): void {
  const clamped = THREE.MathUtils.clamp(fraction, 0, 1);
  const bucket = Math.round(clamped * 64);
  if (bucket === strip.lastBucket) return;
  strip.lastBucket = bucket;

  const ctx = strip.canvas.getContext('2d');
  if (!ctx) return;
  const w = strip.canvas.width;
  const h = strip.canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Match props.hlsli:246-254 vertical fill + exponential bleed above fill waterline.
  // UV v = 0 at bottom (y = 0.7096), v = 1 at top (y = 1.0086); flipY = false so yPix = v * h.
  for (let y = 0; y < h; y++) {
    const heightNorm = (y + 0.5) / h;
    let level = 0;
    if (clamped > 0) {
      // smoothstep(fraction - 0.018, fraction + 0.012, height)
      const t = THREE.MathUtils.clamp((heightNorm - (clamped - 0.018)) / 0.03, 0, 1);
      const smooth = t * t * (3 - 2 * t);
      const lit = 1 - smooth;
      const bleed = Math.pow(2, -28 * Math.max(0, heightNorm - clamped)) * 0.24;
      level = THREE.MathUtils.clamp(lit + bleed, 0, 1);
    }
    const byte = Math.round(level * 255);
    ctx.fillStyle = `rgb(${byte},${byte},${byte})`;
    ctx.fillRect(0, y, w, 1);
  }
  strip.texture.needsUpdate = true;
}

/**
 * Synthesize vertical Y-span UVs on `Base light core` (`lightRole === 3`) meshes
 * matching `SimRender/shaders/props.hlsli:245` (`span = (0.7096, 1.0086)`).
 */
export function ensureBaseCoreVerticalUvs(mesh: THREE.Mesh): PropHpColumnStrip | undefined {
  const posAttr = mesh.geometry?.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return undefined;

  const clonedGeo = mesh.geometry.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    const y = posAttr.getY(i);
    const v = THREE.MathUtils.clamp((y - BASE_CORE_Y_MIN) / BASE_CORE_Y_SPAN, 0, 1);
    uvs[i * 2] = 0.5;
    uvs[i * 2 + 1] = v;
  }
  clonedGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = clonedGeo;

  const strip = createPropHpColumnStrip();
  if (strip) {
    redrawPropHpColumnStrip(strip, 1.0);
  }
  return strip;
}

/**
 * Pure data-driven MJCF `props.xml` kinematic assembly.
 * Parses the ordered rigid-body hierarchy and evaluates all 49 prop transforms from `RenderPropState`.
 */
export class PropAssembly {
  readonly bodies: readonly PropBodyDef[];
  readonly stepSha256: string;

  private constructor(bodies: PropBodyDef[], stepSha256: string) {
    this.bodies = bodies;
    this.stepSha256 = stepSha256;
  }

  static parseMjcf(xml: string): PropAssembly {
    const bodies: PropBodyDef[] = [];
    const stack: number[] = [];
    const used = new Uint8Array(PROP_TRANSFORM_COUNT);
    let stepSha256 = '';

    let pos = 0;
    while (pos < xml.length) {
      const start = xml.indexOf('<', pos);
      if (start < 0) break;

      if (xml.startsWith('<!--', start)) {
        const endComment = xml.indexOf('-->', start + 4);
        if (endComment < 0) break;
        const comment = xml.slice(start + 4, endComment);
        if (comment.includes('stepSha256')) {
          try {
            stepSha256 = readAttr(comment, 'stepSha256', '');
          } catch {
            // ignore optional comment hash
          }
        }
        pos = endComment + 3;
        continue;
      }

      const end = xml.indexOf('>', start + 1);
      if (end < 0) break;
      const tag = xml.slice(start + 1, end).trim();
      pos = end + 1;

      if (!tag || tag.startsWith('?') || tag.startsWith('!')) continue;
      // Split strictly on whitespace (matching SimRender/core/props_mjcf.cpp:167)
      // so closing tags like "/body" preserve their leading slash!
      const spaceIdx = tag.search(/\s/);
      let element = spaceIdx >= 0 ? tag.slice(0, spaceIdx) : tag;
      if (!element.startsWith('/') && element.endsWith('/')) {
        element = element.slice(0, -1);
      }

      if (element === 'body') {
        const name = readAttr(tag, 'name', '');
        if (!name.startsWith('group_')) continue;
        const group = Number.parseInt(name.slice(6), 10);
        if (
          !Number.isInteger(group) ||
          group <= 0 ||
          group >= PROP_TRANSFORM_COUNT ||
          (group >= 24 && group <= 26) ||
          used[group]
        ) {
          continue;
        }
        used[group] = 1;
        const parent = stack.length > 0 ? bodies[stack[stack.length - 1]].group : 0;

        const pRaw = parseNumberList(readAttr(tag, 'pos', '0 0 0'), 3);
        const qRaw = parseNumberList(readAttr(tag, 'quat', '1 0 0 0'), 4);
        const restPos = mujocoPosToThree({ x: pRaw[0], y: pRaw[1], z: pRaw[2] });
        const restQuat = mjcfWxyzQuatToThree(qRaw[0], qRaw[1], qRaw[2], qRaw[3]);
        const rest = new THREE.Matrix4().compose(restPos, restQuat, _tmpScale);

        bodies.push({ group, parent, rest, joints: [] });
        if (!tag.endsWith('/')) {
          stack.push(bodies.length - 1);
        }
      } else if (element === '/body') {
        if (stack.length > 0) stack.pop();
      } else if (element === 'joint' && stack.length > 0) {
        const name = readAttr(tag, 'name', '');
        const type = readAttr(tag, 'type', '');
        if (type !== 'hinge' && type !== 'slide') continue;
        let channel: PropJointChannel;
        try {
          channel = classifyChannel(name);
        } catch {
          continue;
        }
        const team: 0 | 1 = name.includes('_blue_') ? 1 : 0;
        const pivotRaw = parseNumberList(readAttr(tag, 'pos', '0 0 0'), 3);
        const axisRaw = parseNumberList(readAttr(tag, 'axis', '0 0 1'), 3);
        const pivot = mujocoPosToThree({ x: pivotRaw[0], y: pivotRaw[1], z: pivotRaw[2] });
        const axis = mujocoDirToThree({ x: axisRaw[0], y: axisRaw[1], z: axisRaw[2] });
        if (axis.lengthSq() < 1e-12) continue;
        axis.normalize();

        let offset = 0;
        let scale = 1;
        if (channel === 'base' || channel === 'door') {
          const rangeStr = readAttr(tag, 'range', '');
          if (rangeStr) {
            const range = parseNumberList(rangeStr, 2);
            offset = range[0];
            scale = range[1] - range[0];
          }
        }

        bodies[stack[stack.length - 1]].joints.push({
          name,
          channel,
          team,
          slide: type === 'slide',
          pivot,
          axis,
          offset,
          scale,
        });
      }
    }

    return new PropAssembly(bodies, stepSha256);
  }

  private sampleJointValue(joint: PropJointDef, state: RenderPropState): number {
    const coreJoints = joint.team === 0 ? state.redCoreJoints : state.blueCoreJoints;
    switch (joint.channel) {
      case 'energy':
        return state.powerRuneAngleRad;
      case 'base':
        return THREE.MathUtils.clamp(
          joint.team === 0 ? state.redBaseOpening : state.blueBaseOpening,
          0,
          1,
        );
      case 'crown':
        return ((joint.team === 0 ? state.redBaseCrownOffsetMm : state.blueBaseCrownOffsetMm) ?? 0) * 0.001;
      case 'door':
        return THREE.MathUtils.clamp(
          joint.team === 0 ? state.stationDoorOpenRed : state.stationDoorOpenBlue,
          0,
          1,
        );
      case 'outpost':
        return joint.team === 0 ? state.redOutpostAngleRad : state.blueOutpostAngleRad;
      case 'turn':
        return ((joint.team === 0 ? state.redCoreTurnDeg : state.blueCoreTurnDeg) ?? 0) * DEG_TO_RAD;
      case 'shoulder':
        return (coreJoints?.shoulder ?? 0) * DEG_TO_RAD;
      case 'elbow':
        return (coreJoints?.elbow ?? 0) * DEG_TO_RAD;
      case 'wrist':
        return (coreJoints?.wrist ?? 0) * DEG_TO_RAD;
      case 'yaw':
        return (coreJoints?.yaw ?? 0) * DEG_TO_RAD;
      case 'spin':
        return (coreJoints?.spin ?? 0) * DEG_TO_RAD;
      case 'roll':
        return (coreJoints?.roll ?? 0) * DEG_TO_RAD;
      case 'lift':
        return (coreJoints?.lift ?? 0) * 0.001;
      case 'pitch':
        return -(coreJoints?.pitch ?? 0) * DEG_TO_RAD;
      default:
        return 0;
    }
  }

  /**
   * Evaluate all 49 prop world transforms in Three.js Y-up coordinates into `out`.
   */
  evaluateTransforms(state: RenderPropState, out?: THREE.Matrix4[]): THREE.Matrix4[] {
    const result =
      out && out.length === PROP_TRANSFORM_COUNT
        ? out
        : Array.from({ length: PROP_TRANSFORM_COUNT }, () => new THREE.Matrix4());

    result[0].identity();

    for (const body of this.bodies) {
      _tmpLocal.copy(body.rest);
      for (const joint of body.joints) {
        const v = joint.offset + joint.scale * this.sampleJointValue(joint, state);
        if (joint.slide) {
          _tmpPos.copy(joint.axis).multiplyScalar(v);
          _tmpMotion.makeTranslation(_tmpPos.x, _tmpPos.y, _tmpPos.z);
        } else {
          _tmpQuat.setFromAxisAngle(joint.axis, v);
          _tmpRot.makeRotationFromQuaternion(_tmpQuat);
          // Rotation about joint.pivot: T(pivot) * R * T(-pivot)
          _tmpPivotOffset.copy(joint.pivot).applyMatrix4(_tmpRot);
          _tmpMotion.copy(_tmpRot);
          _tmpMotion.setPosition(
            joint.pivot.x - _tmpPivotOffset.x,
            joint.pivot.y - _tmpPivotOffset.y,
            joint.pivot.z - _tmpPivotOffset.z,
          );
        }
        _tmpLocal.multiply(_tmpMotion);
      }
      result[body.group].multiplyMatrices(result[body.parent], _tmpLocal);
    }

    return result;
  }
}

/**
 * Upgrade the Base crystal sleeve (`lightRole === 10`) to `MeshPhysicalMaterial`
 * with clearcoat & polycarbonate IOR (1.49) for studio Fresnel edge sheen without bloom blowout.
 */
export function createCrystalSleevePhysicalMaterial(
  src: THREE.MeshStandardMaterial,
  team: 0 | 1,
): THREE.MeshPhysicalMaterial {
  const mat = new THREE.MeshPhysicalMaterial({
    name: src.name,
    map: src.map,
    normalMap: src.normalMap,
    normalScale: src.normalScale.clone(),
    transparent: true,
    depthWrite: false,
    opacity: 0.38,
    roughness: 0.12,
    metalness: 0.04,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    ior: 1.49,
    envMapIntensity: 1.15,
    color: _tmpCrystalGlass.clone(),
    emissive: (team === 0 ? _tmpTeamRed : _tmpTeamBlue).clone(),
    emissiveIntensity: 1.6,
    side: THREE.FrontSide,
  });
  mat.userData = { ...src.userData };
  return mat;
}

/**
 * Configure baseline material properties for interactive prop light roles
 * (e.g. translucent Fresnel crystal sleeve `lightRole === 10`, unlit dark diffusers).
 */
export function configurePropRoleMaterial(
  material: THREE.MeshStandardMaterial,
  lightRole: number,
  team: 0 | 1,
  hpColumnStrip?: PropHpColumnStrip,
): void {
  if (lightRole === 10) {
    // Crystal sleeve: translucent optical polycarbonate cylinder (SimRender/shaders/forward.hlsl:4-42)
    material.transparent = true;
    material.depthWrite = false;
    material.opacity = 0.38;
    material.roughness = 0.12;
    material.metalness = 0.04;
    material.envMapIntensity = 1.15;
    material.color.copy(_tmpCrystalGlass);
    material.emissive.copy(team === 0 ? _tmpTeamRed : _tmpTeamBlue);
    material.emissiveIntensity = 1.6;
    material.side = THREE.FrontSide;
    if (material instanceof THREE.MeshPhysicalMaterial) {
      material.clearcoat = 1.0;
      material.clearcoatRoughness = 0.08;
      material.ior = 1.49;
    }
    material.needsUpdate = true;
    return;
  }

  if (lightRole === 3 && hpColumnStrip) {
    material.emissiveMap = hpColumnStrip.texture;
    material.needsUpdate = true;
  }

  if (lightRole === 1 || lightRole === 14) {
    // Energy Rune smoked acrylic diffusers: readable studio specular even when unlit
    material.roughness = 0.36;
    material.metalness = 0.04;
    material.envMapIntensity = 0.55;
    material.needsUpdate = true;
  } else if (lightRole === 7) {
    material.color.copy(_tmpCoreUnlit);
    material.roughness = 0.36;
    material.metalness = 0.04;
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  } else if (lightRole === 8 || lightRole === 9) {
    material.roughness = 0.36;
    material.metalness = 0.0;
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  } else if (lightRole > 0 && lightRole !== 11 && lightRole !== 13) {
    material.roughness = 0.32;
    material.metalness = 0.0;
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  } else if (lightRole === 11 || lightRole === 13) {
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  }
}

/**
 * Determine whether a team's Tech Core assembly arm is actively deployed away from its rest pose.
 * Matches `SimRender/core/props.hpp:55` (`stage == 0` idle) so the outer 36-slot ring stays unlit
 * at match start / Main Menu and only illuminates when actively assembling or manipulated.
 */
function isTechCoreDeployed(props: RenderPropState, team: 0 | 1): boolean {
  const turnDeg = team === 0 ? props.redCoreTurnDeg : props.blueCoreTurnDeg;
  if (typeof turnDeg === 'number' && Math.abs(turnDeg) > 0.5) return true;
  const joints = team === 0 ? props.redCoreJoints : props.blueCoreJoints;
  if (!joints) return false;
  const activeTracks: Array<keyof NonNullable<RenderPropState['redCoreJoints']>> = [
    'shoulder',
    'elbow',
    'wrist',
    'yaw',
    'spin',
    'roll',
    'lift',
  ];
  for (const key of activeTracks) {
    const val = joints[key];
    if (typeof val === 'number' && Math.abs(val) > 0.5) return true;
  }
  if (
    typeof joints.pitch === 'number' &&
    Math.abs(joints.pitch) > 0.5 &&
    Math.abs(joints.pitch - 45) > 0.5
  ) {
    return true;
  }
  return false;
}

/**
 * Update emissive states on interactive prop LEDs matching `SimRender/shaders/props.hlsli:157-274`,
 * `SimRender/core/props.hpp:9-60`, and real RMUC broadcast photography:
 *  - role 1, 14: Power rune blades, center R hub, and 5 target bullseyes (100% OFF when idle!)
 *  - role 6: Outpost green dart indicator (ALWAYS crisp emerald when alive)
 *  - role 4, 16: Outpost team armor & status bar LEDs
 *  - role 2, 3, 5, 15: Base status/armor/vertical HP core/green dart crown
 *  - role 7, 8, 9: Tech core ring (OFF on idle!) & subtle steady inner pedestal bars
 *  - role 10: Base crystal sleeve glass tint + HP-driven inner scatter glow
 *  - role 11, 13: Supply station white R & warm chamber lamp
 *  - role 12: Explicit off
 */
export function updatePropEmissiveMaterials(
  targets: readonly PropLightTarget[],
  props: RenderPropState,
  timeSec: number,
): void {
  const coreWave = (timeSec * 0.6) % 1;
  const litMask5 = props.powerRuneLitMask & 0x1f;
  const lockedMask5 = props.powerRuneLockedMask & 0x1f;
  const runeAnyActive = litMask5 !== 0 || lockedMask5 !== 0;
  const runeAllCompleted = lockedMask5 === 0x1f;
  const redCoreActive = isTechCoreDeployed(props, 0);
  const blueCoreActive = isTechCoreDeployed(props, 1);

  for (const target of targets) {
    const { material, lightRole, team, slot } = target;
    const teamCol = team === 0 ? _tmpTeamRed : _tmpTeamBlue;

    // Power rune rotor blades, center hub (role 1) & 5 target bullseyes (role 14)
    if (lightRole === 1 || lightRole === 14) {
      const runeTeamMatch =
        (props.powerRuneTeam === 'red' && team === 0) ||
        (props.powerRuneTeam === 'blue' && team === 1);
      if (!runeTeamMatch || !runeAnyActive) {
        // Idle / unactivated state (props.hlsli:195-196): ALL blades and center R hub completely dark
        material.emissive.copy(_tmpOff);
        material.emissiveIntensity = 0;
        material.color.copy(_tmpDiffuserDark);
        continue;
      }

      if (lightRole === 1 && slot === 5) {
        // Center hub R logo: restrained steady glow when activating (props.hlsli:195 .35 vs 1.35 completed)
        material.emissive.copy(teamCol);
        material.emissiveIntensity = runeAllCompleted ? 11.5 : 6.5;
        material.color.copy(teamCol).multiplyScalar(0.18);
      } else {
        const bit = 1 << Math.min(4, Math.max(0, slot));
        const isLocked = (lockedMask5 & bit) !== 0;
        const isLit = (litMask5 & bit) !== 0;
        if (runeAllCompleted) {
          // Completed rune steady victory illumination (props.hlsli:215 stage == 3)
          material.emissive.copy(teamCol);
          material.emissiveIntensity = lightRole === 14 ? 12.5 : 11.5;
          material.color.copy(teamCol).multiplyScalar(0.18);
        } else if (isLocked) {
          // Hit/locked blade: calm steady saturated color (props.hlsli:221 stage == 2)
          material.emissive.copy(teamCol);
          material.emissiveIntensity = lightRole === 14 ? 9.5 : 8.5;
          material.color.copy(teamCol).multiplyScalar(0.18);
        } else if (isLit) {
          // Active target blade: crisp steady saturated red/blue without whole-blade strobe
          material.emissive.copy(teamCol);
          material.emissiveIntensity = lightRole === 14 ? 13.0 : 10.5;
          material.color.copy(teamCol).multiplyScalar(0.18);
        } else {
          material.emissive.copy(_tmpOff);
          material.emissiveIntensity = 0;
          material.color.copy(_tmpDiffuserDark);
        }
      }
      continue;
    }

    // Outpost green dart guide indicator (lightRole === 6) — crisp emerald lens with tight studio bloom
    if (lightRole === 6) {
      const hp = team === 0 ? props.redOutpostHp : props.blueOutpostHp;
      const alive = hp > 0;
      material.emissive.copy(alive ? _tmpGreen : _tmpOff);
      material.emissiveIntensity = alive ? 11.0 : 0;
      material.color.copy(alive ? _tmpGreen : _tmpDiffuserDark).multiplyScalar(alive ? 0.18 : 1.0);
      continue;
    }

    // Outpost team armor & status LEDs (lightRole === 4, 16)
    if (lightRole === 4 || lightRole === 16) {
      const hp = team === 0 ? props.redOutpostHp : props.blueOutpostHp;
      const owner = team === 0 ? props.redOutpostOwner : props.blueOutpostOwner;
      const alive = hp > 0;
      const hpFrac = THREE.MathUtils.clamp(hp / OUTPOST_MAX_HP_REF, 0, 1);
      const col = owner === 'red' ? _tmpTeamRed : _tmpTeamBlue;
      if (alive) {
        material.emissive.copy(col);
        material.emissiveIntensity = lightRole === 4 ? 13.0 : 11.5 * (0.3 + 0.7 * hpFrac);
        material.color.copy(col).multiplyScalar(0.18);
      } else {
        material.emissive.copy(_tmpOff);
        material.emissiveIntensity = 0;
        material.color.copy(_tmpDiffuserDark);
      }
      continue;
    }

    // Base green dart crown indicator (lightRole === 5) — tight crisp emerald beacon
    if (lightRole === 5) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const alive = hp > 0;
      material.emissive.copy(alive ? _tmpGreen : _tmpOff);
      material.emissiveIntensity = alive ? 11.0 : 0;
      material.color.copy(alive ? _tmpGreen : _tmpDiffuserDark).multiplyScalar(alive ? 0.18 : 1.0);
      continue;
    }

    // Base vertical HP crystal light core (lightRole === 3)
    if (lightRole === 3) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const hpFrac = THREE.MathUtils.clamp(hp / BASE_MAX_HP_REF, 0, 1);
      if (target.hpColumnStrip) {
        redrawPropHpColumnStrip(target.hpColumnStrip, hpFrac);
      }
      if (hpFrac > 0) {
        material.emissive.copy(teamCol);
        material.emissiveIntensity = target.hpColumnStrip ? 13.5 : 13.5 * (0.15 + 0.85 * hpFrac);
        material.color.copy(teamCol).multiplyScalar(0.18);
      } else {
        material.emissive.copy(_tmpOff);
        material.emissiveIntensity = 0;
        material.color.copy(_tmpDiffuserDark);
      }
      continue;
    }

    // Base status & armor lenses (lightRole === 2, 15) — crisp glowing slits with soft studio halo
    if (lightRole === 2 || lightRole === 15) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const alive = hp > 0;
      if (alive) {
        material.emissive.copy(teamCol);
        material.emissiveIntensity = lightRole === 2 ? 12.5 : 10.5;
        material.color.copy(teamCol).multiplyScalar(0.18);
      } else {
        material.emissive.copy(_tmpOff);
        material.emissiveIntensity = 0;
        material.color.copy(_tmpDiffuserDark);
      }
      continue;
    }

    // Base crystal translucent Fresnel sleeve (lightRole === 10) — stays strictly below bloom threshold (1.85)
    if (lightRole === 10) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const hpFrac = THREE.MathUtils.clamp(hp / BASE_MAX_HP_REF, 0, 1);
      material.color.copy(_tmpCrystalGlass);
      if (hpFrac > 0) {
        material.emissive.copy(teamCol);
        material.emissiveIntensity = 0.45 + 1.15 * hpFrac;
        material.opacity = 0.24 + 0.14 * hpFrac;
      } else {
        material.emissive.copy(_tmpOff);
        material.emissiveIntensity = 0;
        material.opacity = 0.20;
      }
      continue;
    }

    // Center tech core LEDs (lightRole === 7, 8, 9) matching SimRender/core/props.hpp:55 (`color{0,1,1}`)
    if (lightRole === 7 || lightRole === 8 || lightRole === 9) {
      const coreActive = team === 0 ? redCoreActive : blueCoreActive;
      if (lightRole === 7) {
        if (!coreActive) {
          // Idle state (props.hlsli:162 `stage == 0 && hue == 0 -> return 0`): outer 36-slot ring 100% OFF!
          material.emissive.copy(_tmpOff);
          material.emissiveIntensity = 0;
          material.color.copy(_tmpCoreUnlit);
        } else {
          // Active assembly sweep along the 36-slot orbital ring (props.hlsli:172-175)
          const posNorm = (slot > 18 ? slot - 1 : slot) / 36;
          const tail = (coreWave - posNorm + 1) % 1;
          const glow = tail < 0.22 ? 1 - THREE.MathUtils.smoothstep(tail, 0.02, 0.22) : 0;
          if (glow > 0.02) {
            _tmpWorkCol.copy(teamCol).lerp(_tmpWhite, 0.18);
            material.emissive.copy(_tmpWorkCol);
            material.emissiveIntensity = 4.5 + 8.5 * glow;
            material.color.copy(_tmpWorkCol).multiplyScalar(0.18);
          } else {
            material.emissive.copy(teamCol);
            material.emissiveIntensity = 2.4;
            material.color.copy(_tmpCoreUnlit);
          }
        }
      } else {
        // Core inner pedestal / socket side bars (roles 8, 9): steady team accent with crisp studio bloom
        material.emissive.copy(teamCol);
        material.emissiveIntensity = coreActive ? 10.0 : 7.5;
        material.color.copy(teamCol).multiplyScalar(0.18);
      }
      continue;
    }

    // Explicit disabled decorative role (props.hlsli:236)
    if (lightRole === 12) {
      material.emissive.copy(_tmpOff);
      material.emissiveIntensity = 0;
      continue;
    }

    // Preserve baseline authored emission for supply station white R (11) & chamber lamp (13)
    material.emissive.copy(target.baseEmissive);
    material.emissiveIntensity = target.baseEmissiveIntensity;
  }
}
