import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import { mjcfWxyzQuatToThree, mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';

export {
  BASE_CORE_Y_MIN, BASE_CORE_Y_SPAN, configurePropRoleMaterial, createCrystalSleevePhysicalMaterial,
  ensureBaseCoreVerticalUvs, type PropHpColumnStrip, type PropLightTarget,
} from './assembly/PropRoleMaterials';
export { BASE_MAX_HP_REF, OUTPOST_MAX_HP_REF, updatePropEmissiveMaterials } from './assembly/PropLights';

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

function readAttr(tag: string, key: string, fallback = ''): string {
  const re = new RegExp(`(?:^|[\\s])${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = re.exec(tag);
  return match?.[1] ?? match?.[2] ?? fallback;
}

function parseNumberList(raw: string, expectedLen: number): number[] {
  const parts = raw.trim().split(/\s+/).filter(Boolean).map(Number);
  if (parts.length !== expectedLen || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid MJCF numeric vector '${raw}' (expected length ${expectedLen})`);
  }
  return parts;
}

function classifyChannel(name: string): PropJointChannel | undefined {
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
      return undefined;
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

function parseJoint(tag: string): PropJointDef | undefined {
  const name = readAttr(tag, 'name');
  const type = readAttr(tag, 'type');
  if (type !== 'hinge' && type !== 'slide') return;
  const channel = classifyChannel(name);
  if (!channel) return;
  const team: 0 | 1 = name.includes('_blue_') ? 1 : 0;
  const pivotRaw = parseNumberList(readAttr(tag, 'pos', '0 0 0'), 3);
  const axisRaw = parseNumberList(readAttr(tag, 'axis', '0 0 1'), 3);
  const pivot = mujocoPosToThree({ x: pivotRaw[0], y: pivotRaw[1], z: pivotRaw[2] });
  const axis = mujocoDirToThree({ x: axisRaw[0], y: axisRaw[1], z: axisRaw[2] });
  if (axis.lengthSq() < 1e-12) return;
  axis.normalize();

  let offset = 0;
  let scale = 1;
  if (channel === 'base' || channel === 'door') {
    const rangeStr = readAttr(tag, 'range');
    if (rangeStr) {
      const range = parseNumberList(rangeStr, 2);
      offset = range[0];
      scale = range[1] - range[0];
    }
  }

  return { name, channel, team, slide: type === 'slide', pivot, axis, offset, scale };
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
          stepSha256 = readAttr(comment, 'stepSha256');
        }
        pos = endComment + 3;
        continue;
      }

      const end = xml.indexOf('>', start + 1);
      if (end < 0) break;
      const tag = xml.slice(start + 1, end).trim();
      pos = end + 1;

      if (!tag || tag.startsWith('?') || tag.startsWith('!')) continue;
      // Split strictly on whitespace (matching backend/render/core/props_mjcf.cpp:167)
      // so closing tags like "/body" preserve their leading slash!
      const spaceIdx = tag.search(/\s/);
      let element = spaceIdx >= 0 ? tag.slice(0, spaceIdx) : tag;
      if (!element.startsWith('/') && element.endsWith('/')) {
        element = element.slice(0, -1);
      }

      if (element === 'body') {
        const name = readAttr(tag, 'name');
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
        const joint = parseJoint(tag);
        if (joint) bodies[stack[stack.length - 1]].joints.push(joint);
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
