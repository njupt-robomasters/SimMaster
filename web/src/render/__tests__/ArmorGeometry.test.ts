import { readFileSync } from 'node:fs';
import { MeshoptDecoder } from 'meshoptimizer';
import { BufferGeometry, Group, Matrix4, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { expect, it } from 'vitest';
import { buildBaseTarget, buildOutpostTarget, predictArmorPlateFrame } from '@/sim/combat/combatTargetBuilders';
import { ARMOR_ROLE } from '../ArmorDisplay';
import type { AssetModelLoader } from '../AssetModelLoader';
import { readRobotProfile } from '../rig/RobotProfile';
import { robotBodyPaths, robotBodyXml } from './robotBodyFixture';
import { mujocoDirToThree, mujocoPosToThree } from '../CoordinateTransform';
import { PROP_GROUP_OUTPOST_BLUE_ROTOR, PROP_GROUP_OUTPOST_RED_ROTOR, PropAssembly } from '../PropAssembly';
import { createSampleFrame } from './renderFrameFixture';

const arena = 'arenas/rmuc2027_7v7/';
const asset = (name: string) => readFileSync(new URL('../../../../assets/' + name, import.meta.url));

it('mounts one shared LI01 at the same physical pose for both rear mount formats', async () => {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const led = await loader.parseAsync(Uint8Array.from(asset('robots/shared/rear-led.glb')).buffer, '');
  const shared = {
    loadGlb: async (name: string) => {
      expect(name).toBe('robots/shared/rear-led.glb');
      return led;
    },
  } as unknown as AssetModelLoader;
  const body = new Group();
  body.name = 'base_link';
  body.position.set(.02, -.04, .07);
  body.scale.setScalar(.25);
  for (const placement of [
    { localPosMm: [-200, 0, 70], tilt: 1 },
    { localPose: { xyz: [-.2, 0, .07], rpyDeg: [0, -45, 180] } },
  ]) {
    const rearLed = { mountLink: body.name, ...placement, inverted: true, clearanceM: .002 };
    const local = {
      loadJson: async (name: string) => name.endsWith('/robot.json')
        ? { ...robotBodyPaths, profileId: 'demo', mounts: { rearLed } } : {},
      loadGlb: async () => ({ scene: body }), loadText: async () => robotBodyXml,
    } as unknown as AssetModelLoader;
    const profile = await readRobotProfile(shared, 1, 'demo', local, new AbortController().signal, () => {});
    expect(profile?.healthBarUvReversed).toBe(true);
    const mounted = profile!.templateRoot.getObjectByName('RearLed')!;
    const normal = new Vector3(-1, 1, 0).normalize();
    const center = new Vector3(-.2, .07, 0).addScaledVector(normal, .002);
    expect(mounted.getWorldPosition(new Vector3()).distanceTo(center)).toBeLessThan(1e-6);
    const surfaces = new Set<string>();
    mounted.traverse(node => {
      if (!(node instanceof Mesh)) return;
      surfaces.add(node.material.name);
      if (node.material.name !== 'health_bar') return;
      const { position, uv } = node.geometry.attributes;
      const point = new Vector3();
      for (let i = 0; i < position.count; ++i) {
        point.fromBufferAttribute(position, i).applyMatrix4(node.matrixWorld).sub(center);
        expect(Math.abs(point.dot(normal) - .0001)).toBeLessThan(.0001);
        expect(Math.abs(point.z + (uv.getX(i) - .5) * .243)).toBeLessThan(.0001);
      }
    });
    expect(surfaces).toEqual(new Set(['led_housing', 'health_bar', 'aux_led']));
    expect(body.children).toHaveLength(0);
  }
});

/** Decode the actual GLB geometry, keeping role and slot metadata without a browser image loader. */
async function screens(name: string, role: number) {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  loader.register(parser => ({
    name: 'armor-geometry',
    async loadMaterial(index: number) {
      const { name, extras } = parser.json.materials[index];
      const mat = new MeshStandardMaterial({ name });
      mat.userData = extras ?? {};
      return mat;
    },
  }));
  const { scene } = await loader.parseAsync(Uint8Array.from(asset(name)).buffer, '');
  scene.updateMatrixWorld(true);
  const result: Mesh<BufferGeometry, MeshStandardMaterial>[] = [];
  scene.traverse(obj => {
    if (obj instanceof Mesh && obj.material.userData.lightRole === role) result.push(obj);
  });
  return result;
}

/** Reconstruct every vertex from the detection frame and the screen UV. This also catches mirrored glyphs. */
function checkPlane(mesh: Mesh, center: Vector3, normal: Vector3, right: Vector3, up: Vector3, world: Matrix4) {
  const pos = mesh.geometry.getAttribute('position');
  const uv = mesh.geometry.getAttribute('uv');
  const normals = mesh.geometry.getAttribute('normal');
  const local = new Vector3(), actual = new Vector3();
  let maxError = 0, minDot = 1;
  let u0 = 1, u1 = 0, v0 = 1, v1 = 0;
  for (let i = 0; i < pos.count; i++) {
    const u = uv.getX(i), v = uv.getY(i);
    u0 = Math.min(u0, u); u1 = Math.max(u1, u);
    v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    local.copy(center).addScaledVector(right, (u - 0.5) * 0.115).addScaledVector(up, (0.5 - v) * 0.100);
    actual.fromBufferAttribute(pos, i).applyMatrix4(world);
    maxError = Math.max(maxError, actual.distanceTo(local));
    minDot = Math.min(minDot, actual.fromBufferAttribute(normals, i).transformDirection(world).dot(normal));
  }
  expect([u0, v0, u1, v1].map(value => Math.round(value * 1000))).toEqual([0, 0, 1000, 1000]);
  expect(maxError, mesh.name).toBeLessThan(0.001);
  expect(minDot, mesh.name).toBeGreaterThan(0.999);
}

it('aligns the shared robot screen and 18 assembled RMUC screens with the hit frames at sub-mm precision', async () => {
  const robot = await screens('robots/shared/armor-module.glb', ARMOR_ROLE.robot);
  expect(robot).toHaveLength(1);
  checkPlane(robot[0], new Vector3(), new Vector3(0, 0, 1), new Vector3(1, 0, 0), new Vector3(0, 1, 0), robot[0].matrixWorld);

  const assembly = PropAssembly.parseMjcf(asset(arena + 'physics/props.xml').toString('utf8'));
  const base = await screens(arena + 'props/base.glb', ARMOR_ROLE.base);
  const outpost = await screens(arena + 'props/outpost.glb', ARMOR_ROLE.outpost);
  expect(base).toHaveLength(12);
  expect(outpost).toHaveLength(3);
  const props = { ...createSampleFrame().props, redBaseOpening: 1, blueBaseOpening: 1,
    redOutpostAngleRad: 0.73, blueOutpostAngleRad: -1.2 };
  const transforms = assembly.evaluateTransforms(props);
  for (const team of ['red', 'blue'] as const) {
    const red = team === 'red';
    const teamBase = base.filter(mesh => mesh.material.userData.team === (red ? 0 : 1));
    const angle = red ? props.redOutpostAngleRad : props.blueOutpostAngleRad;
    const rotor = red ? PROP_GROUP_OUTPOST_RED_ROTOR : PROP_GROUP_OUTPOST_BLUE_ROTOR;
    for (const [target, panels, transform] of [
      [buildBaseTarget(team, 1, true), teamBase, transforms[0]],
      [buildOutpostTarget(team, angle, 0, true), outpost, transforms[rotor]],
    ] as const) {
      for (const plate of target.armorPlates) {
        const mesh = panels.find(panel => panel.material.userData.slot === plate.armorId)!;
        const frame = predictArmorPlateFrame(target, plate, 0);
        checkPlane(mesh, mujocoPosToThree(frame.center), mujocoDirToThree(frame.normal),
          mujocoDirToThree(frame.right), mujocoDirToThree(frame.up), transform.clone().multiply(mesh.matrixWorld));
      }
    }
  }
}, 20_000);
