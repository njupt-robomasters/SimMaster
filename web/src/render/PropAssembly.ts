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

export interface PropLightTarget {
  material: THREE.MeshStandardMaterial;
  lightRole: number;
  team: 0 | 1;
  slot: number;
  joint: number;
  baseEmissive: THREE.Color;
  baseEmissiveIntensity: number;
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

const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3(1, 1, 1);
const _tmpMotion = new THREE.Matrix4();
const _tmpLocal = new THREE.Matrix4();
const _tmpRot = new THREE.Matrix4();
const _tmpPivotOffset = new THREE.Vector3();
const _tmpTeamRed = new THREE.Color(1.0, 0.04, 0.02);
const _tmpTeamBlue = new THREE.Color(0.03, 0.24, 1.0);
const _tmpOff = new THREE.Color(0.0, 0.0, 0.0);
const _tmpGreen = new THREE.Color(0.05, 1.0, 0.16);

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
      const spaceIdx = tag.search(/[\s/]/);
      const element = spaceIdx >= 0 ? tag.slice(0, spaceIdx) : tag;

      if (element === 'body') {
        const name = readAttr(tag, 'name', '');
        if (!name.startsWith('group_')) continue;
        const group = Number.parseInt(name.slice(6), 10);
        if (!Number.isInteger(group) || group <= 0 || group >= PROP_TRANSFORM_COUNT || used[group]) {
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
    switch (joint.channel) {
      case 'energy':
        return state.powerRuneAngleRad;
      case 'base':
        return THREE.MathUtils.clamp(
          joint.team === 0 ? state.redBaseOpening : state.blueBaseOpening,
          0,
          1,
        );
      case 'door':
        return THREE.MathUtils.clamp(
          joint.team === 0 ? state.stationDoorOpenRed : state.stationDoorOpenBlue,
          0,
          1,
        );
      case 'outpost':
        return joint.team === 0 ? state.redOutpostAngleRad : state.blueOutpostAngleRad;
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
 * Update emissive states on interactive prop LEDs (power rune blades, outpost team/HP, base HP).
 */
export function updatePropEmissiveMaterials(
  targets: readonly PropLightTarget[],
  props: RenderPropState,
  timeSec: number,
): void {
  const pulse = 0.72 + 0.28 * Math.sin(timeSec * 6.0);

  for (const target of targets) {
    const { material, lightRole, team, slot } = target;

    // Power rune rotor blades & center hub (energy.glb: lightRole === 1)
    if (lightRole === 1) {
      const runeTeamMatch =
        (props.powerRuneTeam === 'red' && team === 0) ||
        (props.powerRuneTeam === 'blue' && team === 1);
      if (!runeTeamMatch) {
        material.emissive.copy(_tmpOff);
        material.emissiveIntensity = 0;
        continue;
      }
      const teamCol = team === 0 ? _tmpTeamRed : _tmpTeamBlue;
      if (slot === 5) {
        // Center hub R logo
        const lit = props.powerRuneLitMask !== 0 || props.powerRuneLockedMask !== 0;
        material.emissive.copy(teamCol);
        material.emissiveIntensity = lit ? 4.5 : 1.4;
      } else {
        const bit = 1 << Math.min(4, Math.max(0, slot));
        const isLocked = (props.powerRuneLockedMask & bit) !== 0;
        const isLit = (props.powerRuneLitMask & bit) !== 0;
        material.emissive.copy(teamCol);
        if (isLocked) {
          material.emissiveIntensity = 5.5;
        } else if (isLit) {
          material.emissiveIntensity = 4.2 * pulse;
        } else {
          material.emissiveIntensity = 0.12;
        }
      }
      continue;
    }

    // Outpost armor & status LEDs (outpost.glb: lightRole 4, 6, 16)
    if (lightRole === 4 || lightRole === 6 || lightRole === 16) {
      const hp = team === 0 ? props.redOutpostHp : props.blueOutpostHp;
      const owner = team === 0 ? props.redOutpostOwner : props.blueOutpostOwner;
      const alive = hp > 0;
      const col = owner === 'red' ? _tmpTeamRed : _tmpTeamBlue;
      material.emissive.copy(alive ? col : _tmpOff);
      material.emissiveIntensity = alive ? 5.2 : 0;
      continue;
    }

    // Base status / armor LEDs (base.glb: lightRole 2, 3, 5, 15)
    if (lightRole === 2 || lightRole === 3 || lightRole === 5 || lightRole === 15) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const alive = hp > 0;
      if (lightRole === 5) {
        // Green dart/crown indicator
        material.emissive.copy(alive ? _tmpGreen : _tmpOff);
        material.emissiveIntensity = alive ? 3.5 : 0;
      } else {
        material.emissive.copy(alive ? (team === 0 ? _tmpTeamRed : _tmpTeamBlue) : _tmpOff);
        material.emissiveIntensity = alive ? 4.6 : 0;
      }
      continue;
    }

    // Preserve baseline authored emission for decorative prop LEDs
    material.emissive.copy(target.baseEmissive);
    material.emissiveIntensity = target.baseEmissiveIntensity;
  }
}
