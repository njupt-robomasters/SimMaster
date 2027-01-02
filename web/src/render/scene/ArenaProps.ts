import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import {
  updateArenaPropEmissiveMaterials,
  type ArenaPropHpTracker,
  type EnergyRunePatterns,
} from '../ArenaPropMaterials';
import {
  PROP_GROUP_OUTPOST_BLUE_FOOT,
  PROP_GROUP_OUTPOST_BLUE_ROTOR,
  PROP_GROUP_OUTPOST_RED_FOOT,
  PROP_GROUP_OUTPOST_RED_ROTOR,
  PROP_TRANSFORM_COUNT,
  type PropAssembly,
} from '../PropAssembly';
import { bakeLocalMatrices, setJointMatrix } from '../RigidTransforms';
import type { PropBundle } from './ArenaAssets';
import type { ArenaSurfaces } from './ArenaSurfaces';
import { TEAM_BLUE, TEAM_RED } from '../props/arenaPropTextures';
import { mountDartStickers } from './DartStickers';

const DEVICE_PROP_JOINT_RE = /^joint_(\d+)$/;

export const STATION_CHAMBER_LAMP_MAX_INTENSITY = 0.95;
export const STATION_CHAMBER_LAMP_DISTANCE = 1.25;
export const STATION_CHAMBER_LAMP_DECAY = 2.0;

/**
 * Smoothly gate unshadowed dart-station chamber PointLights by door opening so closed doors
 * emit strictly 0 intensity (zero warm light bleed through solid doors/walls) while open
 * chambers receive tightly confined interior warmth (`distance <= 1.35 m`).
 */
export function computeStationChamberLampIntensity(doorOpen: number): number {
  const clamped = THREE.MathUtils.clamp(Number.isFinite(doorOpen) ? doorOpen : 0, 0, 1);
  return STATION_CHAMBER_LAMP_MAX_INTENSITY * THREE.MathUtils.smoothstep(clamped, 0.04, 0.45);
}

export interface DetachedDevicePropJoint {
  node: THREE.Object3D;
  wrapper: THREE.Group;
  group: number;
}

/**
 * Detach exact `joint_<N>` nodes from a Meshopt-quantized device prop GLTF scene into independent
 * `PropGroup_<N>` wrappers while keeping multi-primitive child meshes (`joint_0_1`, `joint_1_2`, ...)
 * attached to their quantized parent group and preserving each node's exact world transform relative
 * to `root` (critical for nested `core.glb` chains such as `joint_10 -> joint_11`).
 */
export function extractDevicePropJoints(root: THREE.Object3D): DetachedDevicePropJoint[] {
  root.updateMatrixWorld(true);
  const invRootWorld = root.parent ? root.matrixWorld.clone().invert() : null;

  const jointNodes: Array<{
    node: THREE.Object3D;
    group: number;
    worldMatrix: THREE.Matrix4;
  }> = [];

  root.traverse((obj) => {
    const match = DEVICE_PROP_JOINT_RE.exec(obj.name);
    if (!match) return;
    const group = Number.parseInt(match[1], 10);
    if (Number.isInteger(group) && group >= 0 && group < PROP_TRANSFORM_COUNT) {
      const worldMatrix = invRootWorld
        ? invRootWorld.clone().multiply(obj.matrixWorld)
        : obj.matrixWorld.clone();
      jointNodes.push({ node: obj, group, worldMatrix });
    }
  });

  const wrappers: DetachedDevicePropJoint[] = [];
  for (const { node, group, worldMatrix } of jointNodes) {
    const wrapper = new THREE.Group();
    wrapper.name = `PropGroup_${group}`;
    wrapper.matrixAutoUpdate = false;
    wrapper.matrix.identity();
    if (node.parent) {
      node.parent.remove(node);
    }
    node.matrix.copy(worldMatrix);
    node.matrix.decompose(node.position, node.quaternion, node.scale);
    node.matrixWorldNeedsUpdate = true;
    wrapper.add(node);
    wrappers.push({ node, wrapper, group });
  }

  return wrappers;
}

function stationChamberLamp(team: 'Red' | 'Blue'): THREE.PointLight {
  const lamp = new THREE.PointLight(
    0xfff0dd, 0, STATION_CHAMBER_LAMP_DISTANCE, STATION_CHAMBER_LAMP_DECAY,
  );
  lamp.name = `StationChamberLamp_${team}`;
  const side = team === 'Red' ? 1 : -1;
  lamp.position.set(side * 12.96, 0.94, side * 6.71);
  lamp.castShadow = false;
  return lamp;
}

// Materials and transforms stay with each assembled arena while it is parked.
// The shared rune pixels are supplied by the manager at render time.
export class ArenaProps {
  private readonly assembly: PropAssembly;
  private readonly propTransformGroups: Array<THREE.Group[]> = Array.from(
    { length: PROP_TRANSFORM_COUNT },
    () => [],
  );
  private readonly propMatrices: THREE.Matrix4[] = Array.from(
    { length: PROP_TRANSFORM_COUNT },
    () => new THREE.Matrix4(),
  );
  private readonly crystalLamps: THREE.PointLight[] = [];
  private readonly stationChamberLamps?: { red: THREE.PointLight; blue: THREE.PointLight };
  private readonly propHpTracker: ArenaPropHpTracker = { baseMaxHp: 10000, outpostMaxHp: 1000 };

  constructor(
    private readonly propsGroup: THREE.Group,
    private readonly surfaces: ArenaSurfaces,
    { assembly, loadedProps, textures }: PropBundle,
  ) {
    this.assembly = assembly;
    const { base, station, energy, core, outpost } = loadedProps;
    for (const gltf of [base, station, energy, core]) {
      if (!gltf) continue;
      const rootClone = gltf.scene.clone(true);
      this.attachDeviceProp(rootClone, textures.armorAtlas);
    }

    if (outpost) {
      // Share calibrated structural (lightRole === 0) materials across Red & Blue Outposts
      // while keeping interactive LED materials (lightRole > 0) strictly independent per instance.
      const outpostStructuralCache = new Map<string, THREE.Material>();
      this.attachOutpostInstance(outpost.scene.clone(true), 0, outpostStructuralCache, textures.armorAtlas);
      this.attachOutpostInstance(outpost.scene.clone(true), 1, outpostStructuralCache, textures.armorAtlas);
    }

    // Couple the inner column to its immediate struts. Limit the radius
    // to the hardware and gate the light as the shields close.
    if (base) {
      for (const team of [0, 1]) {
        const lamp = new THREE.PointLight(team === 0 ? TEAM_RED : TEAM_BLUE, 0, 0.30, 2);
        lamp.position.set(team === 0 ? 11.611 : -11.611, 0.8591, 0);
        this.crystalLamps.push(lamp);
        this.propsGroup.add(lamp);
        this.surfaces.own(lamp);
      }
    }
    if (station) {
      const red = stationChamberLamp('Red');
      const blue = stationChamberLamp('Blue');
      this.stationChamberLamps = { red, blue };
      this.propsGroup.add(red, blue);
      this.surfaces.own(red, blue);
    }

    mountDartStickers(textures, (groupIdx, mesh) => {
      this.surfaces.own(mesh.geometry);
      this.surfaces.ownDecal(mesh.material);
      const wrapper = new THREE.Group();
      wrapper.matrixAutoUpdate = false;
      wrapper.add(mesh);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[groupIdx].push(wrapper);
    });
    bakeLocalMatrices(this.propsGroup);
  }

  private attachDeviceProp(root: THREE.Object3D, armorAtlas: THREE.Texture): void {
    const wrappers = extractDevicePropJoints(root);
    // Lift structural (lightRole === 0) material cache to prop-GLB scope across all joint wrappers
    // to prevent cloning identical PBR materials per joint and inflating WebGPU TSL NodeBuilder compiles.
    const structuralMatCache = new Map<string, THREE.Material>();

    for (const { node, wrapper, group } of wrappers) {
      wrapper.updateMatrixWorld(true);
      this.surfaces.preparePropNodeMaterials(node, null, structuralMatCache, armorAtlas);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[group].push(wrapper);
    }
  }

  private attachOutpostInstance(
    root: THREE.Object3D,
    team: 0 | 1,
    structuralMatCache: Map<string, THREE.Material>,
    armorAtlas: THREE.Texture,
  ): void {
    root.updateMatrixWorld(true);
    const footGroup = team === 0 ? PROP_GROUP_OUTPOST_RED_FOOT : PROP_GROUP_OUTPOST_BLUE_FOOT;
    const rotorGroup = team === 0 ? PROP_GROUP_OUTPOST_RED_ROTOR : PROP_GROUP_OUTPOST_BLUE_ROTOR;

    const staticBase = root.getObjectByName('static_base');
    const rotorArmor = root.getObjectByName('rotor_armor');

    const attachPart = (node: THREE.Object3D | undefined, name: string, group: number) => {
      if (!node) return;
      const wrapper = new THREE.Group();
      wrapper.name = `${name}_${team}`;
      wrapper.matrixAutoUpdate = false;
      wrapper.add(node);
      wrapper.updateMatrixWorld(true);
      this.surfaces.preparePropNodeMaterials(node, team, structuralMatCache, armorAtlas);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[group].push(wrapper);
    };
    attachPart(staticBase, 'OutpostFoot', footGroup);
    attachPart(rotorArmor, 'OutpostRotor', rotorGroup);
  }

  update(props: RenderPropState, timestampMs: number, patterns: EnergyRunePatterns | null): void {
    this.assembly.evaluateTransforms(props, this.propMatrices);
    for (let g = 1; g < PROP_TRANSFORM_COUNT; g++) {
      const wrappers = this.propTransformGroups[g];
      if (wrappers.length === 0) continue;
      const mat = this.propMatrices[g];
      for (const w of wrappers) setJointMatrix(w, mat);
    }
    if (this.surfaces.lights.length > 0) {
      updateArenaPropEmissiveMaterials(
        this.surfaces.lights,
        props,
        timestampMs * 0.001,
        this.propHpTracker,
        patterns,
      );
    }
    for (let team = 0; team < this.crystalLamps.length; ++team) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const opening = team === 0 ? props.redBaseOpening : props.blueBaseOpening;
      const fill = THREE.MathUtils.clamp(hp / this.propHpTracker.baseMaxHp, 0, 1);
      const lamp = this.crystalLamps[team];
      lamp.position.y = 0.7096 + 0.1495 * fill;
      lamp.intensity = 0.16 * fill * THREE.MathUtils.smoothstep(opening, 0.06, 0.36);
      lamp.updateMatrix();
    }
    if (this.stationChamberLamps) {
      const { red, blue } = this.stationChamberLamps;
      red.intensity = computeStationChamberLampIntensity(props.stationDoorOpenRed);
      blue.intensity = computeStationChamberLampIntensity(props.stationDoorOpenBlue);
    }
  }
}
