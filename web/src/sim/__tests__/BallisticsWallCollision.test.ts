import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ArenaId, Vec3Tuple } from '@/contracts';
import {
  ArenaBallisticsCollider,
  BallisticsEngine,
  buildArenaColliderFromXml,
  buildBaseTarget,
  buildOutpostTarget,
  dotVec3,
  getDefaultSpawnPose,
  getRegisteredArenaBallisticsCollider,
  MujocoDirectEngine,
  PhysicsBridge,
  predictArmorPlateFrame,
  RobotManifestRegistry,
  sampleArenaFloorZ,
  unregisterArenaBallisticsCollider,
  vec3,
  type CombatTarget,
  type MujocoWorkerOutbound,
  type WorkerLoadSceneRequest,
  type WorkerStepRequest,
} from '../index';
import { computeBallisticsWorldBounds } from '../sessionFrameAssembler';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

const registry = new RobotManifestRegistry();
let nextReqId = 500;

function readArenaXmls(arenaId: ArenaId): { arenaXml: string; propsXml?: string } {
  const arenaDir = path.join(ASSETS_ROOT, 'arenas', arenaId, 'physics');
  const arenaXml = fs.readFileSync(path.join(arenaDir, 'mujoco.xml'), 'utf8');
  const propsPath = path.join(arenaDir, 'props.xml');
  const propsXml = fs.existsSync(propsPath) ? fs.readFileSync(propsPath, 'utf8') : undefined;
  return { arenaXml, propsXml };
}

function loadRealSceneRequest(
  arenaId: ArenaId,
  robotId = 3,
): WorkerLoadSceneRequest {
  const { arenaXml, propsXml } = readArenaXmls(arenaId);
  const robotDir = path.join(ASSETS_ROOT, 'robots', 'wheel_leg');
  const manifest = JSON.parse(fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8'));
  registry.register(manifest);

  const physicsPath = manifest.physicsPath as string;
  const robotXml = fs.readFileSync(path.join(robotDir, physicsPath), 'utf8');
  const physicsDir = path.dirname(path.join(robotDir, physicsPath));

  const meshPaths = new Set<string>();
  const regex = /<mesh[^>]+file="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(robotXml)) !== null) {
    meshPaths.add(match[1]);
  }

  const collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }> = [];
  for (const rel of meshPaths) {
    const buf = fs.readFileSync(path.join(physicsDir, rel));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    collisionMeshes.push({ relativePath: rel, bytes: ab });
  }

  const spawn = getDefaultSpawnPose(arenaId, robotId);
  const floorZ = sampleArenaFloorZ(arenaId, spawn.position.x, spawn.position.y);
  return {
    type: 'load-scene',
    requestId: nextReqId++,
    arenaId,
    arenaXml,
    propsXml,
    robotXml,
    robotManifest: manifest,
    spawnPosition: {
      x: spawn.position.x,
      y: spawn.position.y,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad: spawn.yawRad,
    collisionMeshes,
  };
}

function fireAndTrace(
  engine: BallisticsEngine,
  collider: ArenaBallisticsCollider,
  origin: Vec3Tuple,
  direction: Vec3Tuple,
  speedMps: number,
  ammoType: '17mm' | '42mm',
  stepsMs = 200,
  targets: readonly CombatTarget[] = [],
) {
  engine.clear();
  const shot = engine.spawnProjectile(3, origin, direction, speedMps, ammoType);
  const positions: Vec3Tuple[] = [{ ...shot.position }];
  const hits = [];
  const bounds = { halfWidthX: 20, halfDepthY: 20, collider };
  for (let i = 0; i < stepsMs; i++) {
    hits.push(...engine.step(0.001, targets, bounds));
    const cur = engine.activeProjectiles.find((p) => p.id === shot.id);
    if (!cur) break;
    positions.push({ ...cur.position });
  }
  const finalShot = engine.activeProjectiles.find((p) => p.id === shot.id) ?? shot;
  return { shot: finalShot, positions, hits };
}

describe('Ballistics Wall Collision — 1:1 Native MuJoCo Parity & Zero Penetration', () => {
  afterEach(() => {
    unregisterArenaBallisticsCollider('rmuc2027_7v7');
    unregisterArenaBallisticsCollider('rmul2027_3v3');
    unregisterArenaBallisticsCollider('rmul2027_1v1');
    unregisterArenaBallisticsCollider('lab_flat');
  });

  it.each(['red', 'blue'] as const)('blocks horizontal and descending shots above the %s armor without covering any sensor', team => {
    const { arenaXml, propsXml } = readArenaXmls('rmuc2027_7v7');
    const collider = buildArenaColliderFromXml('rmuc2027_7v7', arenaXml, propsXml);
    const engine = new BallisticsEngine();
    const base = buildBaseTarget(team, 1, true);
    const post = buildOutpostTarget(team, 0, 0, true);
    const sign = team === 'red' ? 1 : -1;
    for (const target of [base, post]) {
      const center = target.position;
      const z = target === base ? 1.26 : center.z + 1.40;
      const starts = [vec3(center.x - sign, center.y, z), vec3(center.x, center.y, z + 1)];
      const dirs = [vec3(sign, 0, 0), vec3(0, 0, -1)];
      for (const [i, origin] of starts.entries()) {
        const hit = collider.raycast(origin, dirs[i], 1.1);
        expect(hit?.geomName).toMatch(target === base ? /_(crown|upper)_ray$/ : /_top_ray$/);
        for (const ammo of ['17mm', '42mm'] as const) {
          const { hits, shot } = fireAndTrace(engine, collider, origin, dirs[i], ammo === '17mm' ? 24 : 16, ammo, 85, [target]);
          expect(shot.bounceCount).toBeGreaterThan(0);
          expect(dotVec3(shot.velocity, dirs[i])).toBeLessThan(0);
          expect(hits).toHaveLength(0);
        }
      }
      for (const plate of target.armorPlates) {
        const { center: p, normal: n } = predictArmorPlateFrame(target, plate, 0);
        const origin = vec3(p.x + n.x * .45, p.y + n.y * .45, p.z + n.z * .45);
        const { hits } = fireAndTrace(engine, collider, origin, vec3(-n.x, -n.y, -n.z), 24, '17mm', 35, [target]);
        expect(hits, target.kind + ' ' + plate.armorId).toMatchObject([{ targetId: target.targetId, armorId: plate.armorId }]);
      }
    }
    const p = predictArmorPlateFrame(base, base.armorPlates[0], 0).center;
    const result = fireAndTrace(engine, collider, vec3(p.x - sign, p.y, p.z + .01), vec3(sign, 0, 0), 24, '17mm', 80, [base]);
    expect(result.hits).toMatchObject([{ targetId: base.targetId, armorId: 0 }]);
    expect(result.hits[0].impactNormalSpeedMps).toBeLessThan(12);
  });

  it('matches live MuJoCo WASM mj_ray within < 2 mm across rmuc2027_7v7, rmul2027_3v3, rmul2027_1v1, and lab_flat (both WASM-extracted & XML-parsed colliders)', async () => {
    const cases: Array<{
      arenaId: ArenaId;
      rays: Array<{ label: string; origin: Vec3Tuple; dir: Vec3Tuple; expectHit: boolean }>;
    }> = [
      {
        arenaId: 'rmuc2027_7v7',
        rays: [
          { label: '7v7 wall_pos_x', origin: vec3(12.0, 0, 1.0), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 wall_neg_y', origin: vec3(0, -6.0, 1.0), dir: vec3(0, -1, 0), expectHit: true },
          { label: '7v7 concrete_20_0_0 bunker wall', origin: vec3(-9.5, -5.5, 0.5), dir: vec3(-1, 0, 0), expectHit: true },
          { label: '7v7 concrete_398_0_0 tall wall', origin: vec3(12.3, -5.0, 1.2), dir: vec3(0, -1, 0), expectHit: true },
          { label: '7v7 ultra-thin concrete_25_0_0 (2.1cm)', origin: vec3(-13.75, -6.0, 0.5), dir: vec3(0, -1, 0), expectHit: true },
          { label: '7v7 central foundation_4_0_0', origin: vec3(0.4, -1.5, 0.5), dir: vec3(0, 1, 0), expectHit: true },
          { label: '7v7 central red_foundation_bevel_0 (free air above deck topZ=0.275)', origin: vec3(2.5, -0.8, 0.32), dir: vec3(-1, 0, 0), expectHit: true },
          { label: '7v7 road_18_0_3 elevated wall', origin: vec3(10.5, -4.3, 0.4), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 red_station_left_0 wall', origin: vec3(13.0, -7.4, 0.8), dir: vec3(0, 1, 0), expectHit: true },
          { label: '7v7 red_station_rear_0 wall', origin: vec3(12.8, -6.7, 0.8), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 red_rack_cells_0', origin: vec3(12.0, 6.55, 0.5), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 red_tunnel_incline_0 ceiling', origin: vec3(4.65, 5.25, 0.15), dir: vec3(0, 0, 1), expectHit: true },
          { label: '7v7 sloped court_floor_pos_y', origin: vec3(0, 4.0, 1.0), dir: vec3(0, 0, -1), expectHit: true },
          { label: '7v7 sloped court_floor_neg_y', origin: vec3(0, -4.0, 1.0), dir: vec3(0, 0, -1), expectHit: true },
          { label: '7v7 prop_energy_red_upright_0 pillar', origin: vec3(0.0, 0.8, 1.5), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 prop_energy_hub cylinder', origin: vec3(0, 0, 1.8), dir: vec3(0, 0, 1), expectHit: true },
          { label: '7v7 prop_outpost_red_shaft_ray (group 4)', origin: vec3(2.0, 3.864, 0.7), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 prop_base_red_shaft_ray (group 4)', origin: vec3(10.5, 0, 0.5), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 prop_station_red_door_geom (closed)', origin: vec3(11.5, -6.7, 0.7), dir: vec3(1, 0, 0), expectHit: true },
          { label: '7v7 open sky ray misses', origin: vec3(5.0, 0, 2.0), dir: vec3(0, 0, 1), expectHit: false },
        ],
      },
      {
        arenaId: 'rmul2027_3v3',
        rays: [
          { label: '3v3 wall_pos_x', origin: vec3(5.0, 0, 1.0), dir: vec3(1, 0, 0), expectHit: true },
          { label: '3v3 red_highland_0 side', origin: vec3(0.5, -1.0, 0.1), dir: vec3(1, 0, 0), expectHit: true },
          { label: '3v3 red_ledge_0 wall', origin: vec3(0.5, -0.8, 0.3), dir: vec3(1, 0, 0), expectHit: true },
          { label: '3v3 red_jamb_0_0 (above border z=0.20)', origin: vec3(1.8, -3.9, 0.23), dir: vec3(1, 0, 0), expectHit: true },
          { label: '3v3 red_lintel_0 from below', origin: vec3(2.5, -3.45, 0.1), dir: vec3(0, 0, 1), expectHit: true },
          { label: '3v3 red_supply_0', origin: vec3(4.5, -3.75, 0.25), dir: vec3(1, 0, 0), expectHit: true },
          { label: '3v3 blue_ledge_0 wall', origin: vec3(-0.5, 0.8, 0.3), dir: vec3(-1, 0, 0), expectHit: true },
        ],
      },
      {
        arenaId: 'rmul2027_1v1',
        rays: [
          { label: '1v1 wall_pos_x', origin: vec3(1.5, 0, 1.0), dir: vec3(1, 0, 0), expectHit: true },
          { label: '1v1 rotated barrier_0 front', origin: vec3(-0.8935, -0.8, 0.15), dir: vec3(0, 1, 0), expectHit: true },
          { label: '1v1 rotated barrier_1 front', origin: vec3(0.8935, 0.8, 0.15), dir: vec3(0, -1, 0), expectHit: true },
          // Point inside unrotated AABB of barrier_0, but strictly OUTSIDE the rotated 37.3 deg OBB!
          { label: '1v1 rotated barrier_0 corner miss', origin: vec3(-1.35, 0.42, 0.15), dir: vec3(0, 0, -1), expectHit: true },
        ],
      },
      {
        arenaId: 'lab_flat',
        rays: [
          { label: 'lab_flat ground plane', origin: vec3(10, -5, 1.5), dir: vec3(0, 0, -1), expectHit: true },
          { label: 'lab_flat upward miss', origin: vec3(10, -5, 1.5), dir: vec3(0, 0, 1), expectHit: false },
        ],
      },
    ];

    const mjEngine = new MujocoDirectEngine();
    try {
      for (const arenaCase of cases) {
        const req = loadRealSceneRequest(arenaCase.arenaId);
        const loaded = await mjEngine.loadScene(req);
        expect(loaded.ok).toBe(true);
        expect(loaded.arenaCollider).toBeDefined();

        const wasmCollider = ArenaBallisticsCollider.fromSnapshot(loaded.arenaCollider!);
        const xmlCollider = buildArenaColliderFromXml(arenaCase.arenaId, req.arenaXml, req.propsXml);

        expect(wasmCollider.geomCount).toBeGreaterThan(0);
        expect(xmlCollider.geomCount).toBe(wasmCollider.geomCount);

        for (const r of arenaCase.rays) {
          const mjHit = mjEngine.castAuthoritativeProjectileRay(r.origin, r.dir);
          const wasmHit = wasmCollider.raycast(r.origin, r.dir, 50);
          const xmlHit = xmlCollider.raycast(r.origin, r.dir, 50);

          expect(mjHit.hit, `${r.label}: mj_ray hit`).toBe(r.expectHit);
          expect(Boolean(wasmHit), `${r.label}: wasmCollider hit`).toBe(r.expectHit);
          expect(Boolean(xmlHit), `${r.label}: xmlCollider hit`).toBe(r.expectHit);

          if (r.expectHit) {
            expect(Math.abs(wasmHit!.distance - mjHit.distance), `${r.label}: wasm vs mj_ray`).toBeLessThan(0.002);
            expect(Math.abs(xmlHit!.distance - mjHit.distance), `${r.label}: xml vs mj_ray`).toBeLessThan(0.002);
          }
        }
      }
    } finally {
      mjEngine.dispose();
    }
  }, 30000);

  it('blocks 17mm and 42mm projectiles (up to 30 m/s & close-range) across EVERY 7V7 wall category with 0% penetration', () => {
    const { arenaXml, propsXml } = readArenaXmls('rmuc2027_7v7');
    const collider = buildArenaColliderFromXml('rmuc2027_7v7', arenaXml, propsXml);
    const engine = new BallisticsEngine();

    const wallShots: Array<{
      name: string;
      origin: Vec3Tuple;
      dir: Vec3Tuple;
      speed: number;
      ammo: '17mm' | '42mm';
      assertNoPenetration: (positions: readonly Vec3Tuple[]) => void;
    }> = [
      {
        name: 'Perimeter glass wall_pos_x (x = 14.0)',
        origin: vec3(12.5, 0, 1.0),
        dir: vec3(1, 0, 0),
        speed: 30,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          expect(Math.max(...pts.map((p) => p.x))).toBeLessThanOrEqual(14.0);
        },
      },
      {
        name: 'Tall sloped concrete bunker wall concrete_20_0_0 (front face x≈-10.33 at z=0.55, back face x=-10.367)',
        origin: vec3(-9.2, -5.5, 0.55),
        dir: vec3(-1, 0, 0),
        speed: 30,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          // Exact front bevel face at z=0.55 is x≈-10.330; 17mm radius stops at x≈-10.321, NEVER crosses back x=-10.367!
          expect(Math.min(...pts.map((p) => p.x))).toBeGreaterThan(-10.335);
        },
      },
      {
        name: 'High-speed 42mm into concrete_20_0_0',
        origin: vec3(-9.2, -5.5, 0.55),
        dir: vec3(-1, 0, 0),
        speed: 30,
        ammo: '42mm',
        assertNoPenetration: (pts) => {
          expect(Math.min(...pts.map((p) => p.x))).toBeGreaterThan(-10.325);
        },
      },
      {
        name: 'Ultra-thin 2.1cm concrete wall concrete_25_0_0 (30 m/s = 3.0cm/ms > wall thickness!)',
        origin: vec3(-13.75, -6.70, 0.55),
        dir: vec3(0, -1, 0),
        speed: 30,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          // Wall face is around y = -6.83..-6.86; must NEVER reach y < -6.87!
          expect(Math.min(...pts.map((p) => p.y))).toBeGreaterThan(-6.87);
        },
      },
      {
        name: 'Central elevated island 45-deg diagonal foundation wall foundation_4_0_0',
        origin: vec3(0.4, -1.2, 0.5),
        dir: vec3(0, 1, 0),
        speed: 25,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          // Exact diagonal face raycast check: bullet MUST stay on the outward side of hit plane & deflect +X!
          const rayHit = collider.raycast(vec3(0.4, -1.2, 0.5), vec3(0, 1, 0), 5)!;
          expect(rayHit).not.toBeNull();
          for (const p of pts) {
            const signedOut =
              (p.x - rayHit.position.x) * rayHit.normal.x +
              (p.y - rayHit.position.y) * rayHit.normal.y +
              (p.z - rayHit.position.z) * rayHit.normal.z;
            expect(signedOut).toBeGreaterThanOrEqual(-0.002);
          }
          expect(pts[pts.length - 1].x).toBeGreaterThan(0.5);
        },
      },
      {
        name: 'Elevated base road wall road_18_0_3 (x in [11.50, 12.00])',
        origin: vec3(10.5, -4.3, 0.45),
        dir: vec3(1, 0, 0),
        speed: 25,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          expect(Math.max(...pts.map((p) => p.x))).toBeLessThanOrEqual(11.52);
        },
      },
      {
        name: 'Dart station wall red_station_left_0 (y in [-7.13, -7.065], z up to 1.54)',
        origin: vec3(13.0, -7.35, 0.9),
        dir: vec3(0, 1, 0),
        speed: 30,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          expect(Math.max(...pts.map((p) => p.y))).toBeLessThanOrEqual(-7.12);
        },
      },
      {
        name: 'Tunnel lintel red_tunnel_incline_0 (z in [0.32, 0.42])',
        origin: vec3(4.65, 5.24, 0.15),
        dir: vec3(0, 0, 1),
        speed: 25,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          expect(Math.max(...pts.map((p) => p.z))).toBeLessThanOrEqual(0.34);
        },
      },
      {
        name: 'Energy mechanism 45-deg upright pillar prop_energy_red_upright_0',
        origin: vec3(0.0, 0.8, 1.5),
        dir: vec3(1, 0, 0),
        speed: 30,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          // 45-deg diagonal pillar face normal is (-0.707, -0.707, 0): every point stays strictly outside!
          const rayHit = collider.raycast(vec3(0.0, 0.8, 1.5), vec3(1, 0, 0), 5)!;
          expect(rayHit).not.toBeNull();
          expect(rayHit.geomName).toBe('prop_energy_red_upright_0');
          for (const p of pts) {
            const signedOut =
              (p.x - rayHit.position.x) * rayHit.normal.x +
              (p.y - rayHit.position.y) * rayHit.normal.y +
              (p.z - rayHit.position.z) * rayHit.normal.z;
            expect(signedOut).toBeGreaterThanOrEqual(-0.002);
          }
          // Reflected bullet deflects in -Y off the 45-deg face
          expect(pts[pts.length - 1].y).toBeLessThan(0.5);
        },
      },
      {
        name: 'Outpost narrow ballistic shaft prop_outpost_red_shaft_ray (group 4 cylinder)',
        origin: vec3(2.2, 3.864, 0.65),
        dir: vec3(1, 0, 0),
        speed: 25,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          // Shaft centered at x=3.100, radius=0.18 -> front face x=2.92
          expect(Math.max(...pts.map((p) => p.x))).toBeLessThanOrEqual(2.94);
        },
      },
      {
        name: 'Close-range shot 3cm from concrete_20_0_0 wall',
        origin: vec3(-10.27, -5.5, 0.55),
        dir: vec3(-1, 0, 0),
        speed: 30,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          expect(Math.min(...pts.map((p) => p.x))).toBeGreaterThan(-10.335);
        },
      },
      {
        name: 'Muzzle clipped 5mm INSIDE concrete_20_0_0 wall (must reflect back, NEVER pass through!)',
        origin: vec3(-10.335, -5.5, 0.55),
        dir: vec3(-1, 0, 0),
        speed: 30,
        ammo: '17mm',
        assertNoPenetration: (pts) => {
          // Must reflect out in +X and NEVER pass through far face at x = -10.367!
          expect(Math.min(...pts.map((p) => p.x))).toBeGreaterThan(-10.35);
          expect(pts[pts.length - 1].x).toBeGreaterThan(-10.25);
        },
      },
    ];

    for (const testCase of wallShots) {
      const res = fireAndTrace(
        engine,
        collider,
        testCase.origin,
        testCase.dir,
        testCase.speed,
        testCase.ammo,
        150,
      );
      expect(res.shot.hasImpacted, `${testCase.name}: must impact`).toBe(true);
      expect(res.shot.bounceCount, `${testCase.name}: bounceCount >= 1`).toBeGreaterThanOrEqual(1);
      testCase.assertNoPenetration(res.positions);
    }

    // Sloped 7V7 court_floor_pos_y at Blue 3 spawn (-5.95, 2.2): true MuJoCo floor slopes downward (~z = -0.058m, NOT flat z = 0)
    const floorHit = collider.raycast(vec3(-5.95, 2.2, 1.0), vec3(0, 0, -1), 5)!;
    expect(floorHit).not.toBeNull();
    expect(floorHit.geomName).toBe('court_floor_pos_y');
    expect(floorHit.position.z).toBeLessThan(-0.04);
    engine.clear();
    const dropShot = engine.spawnProjectile(3, vec3(-5.95, 2.2, 0.5), vec3(0, 0, -1), 8, '17mm');
    const bounds = { halfWidthX: 20, halfDepthY: 20, collider };
    for (let i = 0; i < 150; i++) engine.step(0.02, [], bounds);
    const settled = engine.activeProjectiles.find((p) => p.id === dropShot.id);
    expect(settled?.isResting).toBe(true);
    // Pellet rolled slightly downhill along the 1.5 deg sloped court_floor_pos_y; check exact height at resting (x, y)!
    const settledFloorHit = collider.raycast(vec3(settled!.position.x, settled!.position.y, 1.0), vec3(0, 0, -1), 5)!;
    expect(settledFloorHit).not.toBeNull();
    expect(settled!.position.z).toBeLessThan(-0.04);
    expect(
      Math.abs(settled!.position.z - (settledFloorHit.position.z + engine.config.collisionRadius17mmM)),
    ).toBeLessThan(0.002);
  });

  it('blocks shots against 3V3 highland/ledge/jamb/supply walls and 1V1 rotated diagonal OBB barriers with exact rotated reflection', () => {
    // 1. RMUL 2027 3V3 interior convex meshes
    const xml3 = readArenaXmls('rmul2027_3v3');
    const col3 = buildArenaColliderFromXml('rmul2027_3v3', xml3.arenaXml);
    const engine = new BallisticsEngine();

    // red_ledge_0 spans x=[1.50, 1.65], y=[-1.70, 0.10], z=[0, 0.40]
    const ledgeRes = fireAndTrace(engine, col3, vec3(0.5, -0.8, 0.3), vec3(1, 0, 0), 30, '17mm', 100);
    expect(ledgeRes.shot.hasImpacted).toBe(true);
    expect(Math.max(...ledgeRes.positions.map((p) => p.x))).toBeLessThanOrEqual(1.505);

    // red_highland_0 side wall x=[1.50, 3.50], z=[0, 0.20]
    const highlandRes = fireAndTrace(engine, col3, vec3(0.8, 0.5, 0.12), vec3(1, 0, 0), 25, '42mm', 100);
    expect(highlandRes.shot.hasImpacted).toBe(true);
    expect(Math.max(...highlandRes.positions.map((p) => p.x))).toBeLessThanOrEqual(1.505);

    // red_supply_0 x=[5.25, 6.00], y=[-4.00, -3.55], z=[0, 0.403]
    const supplyRes = fireAndTrace(engine, col3, vec3(4.5, -3.75, 0.25), vec3(1, 0, 0), 25, '17mm', 100);
    expect(supplyRes.shot.hasImpacted).toBe(true);
    expect(Math.max(...supplyRes.positions.map((p) => p.x))).toBeLessThanOrEqual(5.26);

    // 2. RMUL 2027 1V1 rotated diagonal barriers (`euler="0 0 0.65108"`, 37.3 deg)
    const xml1 = readArenaXmls('rmul2027_1v1');
    const col1 = buildArenaColliderFromXml('rmul2027_1v1', xml1.arenaXml);

    // Shoot along +Y directly at barrier_0 center (-0.8935, 0.0611, 0.21)
    const theta = 0.65108;
    const expectedNormal = vec3(Math.sin(theta), -Math.cos(theta), 0); // outward face facing -Y/+X
    const hitInfo = col1.raycast(vec3(-0.8935, -0.8, 0.18), vec3(0, 1, 0), 5);
    expect(hitInfo).not.toBeNull();
    expect(dotVec3(hitInfo!.normal, expectedNormal)).toBeGreaterThan(0.999);

    const barrierRes = fireAndTrace(engine, col1, vec3(-0.8935, -0.6, 0.18), vec3(0, 1, 0), 30, '17mm', 80);
    expect(barrierRes.shot.hasImpacted).toBe(true);
    // Every single position MUST remain strictly on the front side of the rotated barrier_0 face (halfY = 0.1379)!
    const barrierCenter = vec3(-0.8935, 0.0611, 0.21);
    for (const p of barrierRes.positions) {
      const signedFrontDist =
        (p.x - barrierCenter.x) * expectedNormal.x + (p.y - barrierCenter.y) * expectedNormal.y;
      expect(signedFrontDist).toBeGreaterThanOrEqual(0.1379);
    }
    // Because face normal has +X component (+sin(37.3°) = +0.606), reflected velocity MUST deflect in +X!
    expect(barrierRes.positions[barrierRes.positions.length - 1].x).toBeGreaterThan(-0.85);

    // Shoot past rotated barrier_0 corner (inside its unrotated AABB, outside the rotated OBB!) -> MUST NOT false-hit!
    const cornerPassHit = col1.raycast(vec3(-1.35, 0.42, 0.18), vec3(0, 1, 0), 0.5);
    expect(cornerPassHit).toBeNull();
  });

  it('prevents damaging enemies behind walls while keeping Base & Outpost armor plates 100% hittable (group 5 driving hulls excluded)', () => {
    const { arenaXml, propsXml } = readArenaXmls('rmuc2027_7v7');
    const collider = buildArenaColliderFromXml('rmuc2027_7v7', arenaXml, propsXml);
    const engine = new BallisticsEngine();

    // 1. Enemy robot placed directly behind concrete_20_0_0 (x in [-10.37, -10.30]) -> MUST take 0 hits!
    const occludedEnemy: CombatTarget = {
      targetId: 103,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(-11.2, -5.5, 0.55),
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.25,
      hullHeightM: 0.5,
      isAlive: true,
      armorPlates: [
        {
          armorId: 0,
          localCenterM: vec3(0.25, 0, 0),
          localNormal: vec3(1, 0, 0),
          ...ARMOR_HIT_AREA,
        },
      ],
    };
    const blockedRes = fireAndTrace(
      engine,
      collider,
      vec3(-9.2, -5.5, 0.56),
      vec3(-1, 0, 0.005),
      25,
      '17mm',
      150,
      [occludedEnemy],
    );
    expect(blockedRes.hits).toHaveLength(0);
    expect(collider.hasClearLineOfSight(vec3(-9.2, -5.5, 0.55), vec3(-10.95, -5.5, 0.55), 103)).toBe(false);

    // 2. Red Outpost armor plate #0 MUST still register damage (group 5 pillar hull is excluded!)
    const redOutpost = buildOutpostTarget('red', 0, 0, true);
    const outpostFrame = predictArmorPlateFrame(redOutpost, redOutpost.armorPlates[0], 0);
    const outpostOrigin = vec3(
      outpostFrame.center.x + outpostFrame.normal.x * 1.2,
      outpostFrame.center.y + outpostFrame.normal.y * 1.2,
      outpostFrame.center.z + outpostFrame.normal.z * 1.2 + 0.015,
    );
    const outpostDir = vec3(-outpostFrame.normal.x, -outpostFrame.normal.y, -outpostFrame.normal.z);
    const outpostRes = fireAndTrace(engine, collider, outpostOrigin, outpostDir, 25, '17mm', 120, [redOutpost]);
    expect(outpostRes.hits.some((h) => h.targetId === 11 && h.armorId === 0)).toBe(true);

    // 3. Red Base upper armor plate #0 MUST register damage once AND rebound visibly outward/upward (never vanish into base!)
    const redBase = buildBaseTarget('red', 1.0, true);
    const baseFrame = predictArmorPlateFrame(redBase, redBase.armorPlates[0], 0);
    const baseOrigin = vec3(
      baseFrame.center.x + baseFrame.normal.x * 1.0,
      baseFrame.center.y + baseFrame.normal.y * 1.0,
      baseFrame.center.z + baseFrame.normal.z * 1.0 + 0.01,
    );
    const baseDir = vec3(-baseFrame.normal.x, -baseFrame.normal.y, -baseFrame.normal.z);
    const baseRes = fireAndTrace(engine, collider, baseOrigin, baseDir, 25, '17mm', 120, [redBase]);
    expect(baseRes.hits.filter((h) => h.targetId === 10 && h.armorId === 0)).toHaveLength(1);
    expect(baseRes.shot.hasHitTarget).toBe(true);
    expect(baseRes.shot.isExpired).toBe(false);
    // Final position after rebound must move clear outward along base upper plate normal (not trapped inside base!)
    const finalBasePt = baseRes.positions[baseRes.positions.length - 1];
    const outwardClearance =
      (finalBasePt.x - baseFrame.center.x) * baseFrame.normal.x +
      (finalBasePt.y - baseFrame.center.y) * baseFrame.normal.y +
      (finalBasePt.z - baseFrame.center.z) * baseFrame.normal.z;
    expect(outwardClearance).toBeGreaterThan(0.3);

    // Same verification for 42mm Heavy (90HA TPE) hitting Red Base upper armor plate #0
    const baseRes42 = fireAndTrace(engine, collider, baseOrigin, baseDir, 16, '42mm', 150, [redBase]);
    expect(baseRes42.hits.filter((h) => h.targetId === 10 && h.armorId === 0)).toHaveLength(1);
    expect(baseRes42.shot.hasHitTarget).toBe(true);
    expect(baseRes42.shot.isExpired).toBe(false);
    const finalBasePt42 = baseRes42.positions[baseRes42.positions.length - 1];
    const outwardClearance42 =
      (finalBasePt42.x - baseFrame.center.x) * baseFrame.normal.x +
      (finalBasePt42.y - baseFrame.center.y) * baseFrame.normal.y +
      (finalBasePt42.z - baseFrame.center.z) * baseFrame.normal.z;
    expect(outwardClearance42).toBeGreaterThan(0.3);
  });

  it('tracks live dynamic prop transforms (dart station door blocks when closed, opens cleanly when door=1)', async () => {
    const mjEngine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('rmuc2027_7v7');
      const loaded = await mjEngine.loadScene(req);
      expect(loaded.ok).toBe(true);
      const collider = ArenaBallisticsCollider.fromSnapshot(loaded.arenaCollider!);

      // Closed dart station door (stationDoorOpenRed = 0): shot into doorway at z=0.75 MUST hit door!
      const closedHit = collider.raycast(vec3(11.8, -6.7, 0.75), vec3(1, 0, 0), 2.0);
      expect(closedHit).not.toBeNull();
      expect(closedHit!.geomName).toBe('prop_station_red_door_geom');
      expect(closedHit!.distance).toBeLessThan(0.9);

      // Step MuJoCo with stationDoorOpenRed = 1 -> emits dynamicPropTransforms sliding door upward!
      const stepReq: WorkerStepRequest = {
        type: 'step',
        dtSec: 0.01,
        moveForward: 0,
        moveRight: 0,
        spinTop: false,
        jump: false,
        gimbalWorldYawRad: Math.PI,
        gimbalPitchRad: 0,
        driveCutActive: true,
        props: {
          redBaseOpening: 0,
          blueBaseOpening: 0,
          redBaseHp: 5000,
          blueBaseHp: 5000,
          redOutpostAngleRad: 0,
          blueOutpostAngleRad: 0,
          redOutpostHp: 1500,
          blueOutpostHp: 1500,
          redOutpostOwner: 'red',
          blueOutpostOwner: 'blue',
          powerRuneAngleRad: 0,
          powerRuneLitMask: 0,
          powerRuneLockedMask: 0,
          powerRuneTeam: 'none',
          stationDoorOpenRed: 1,
          stationDoorOpenBlue: 0,
        },
      };
      const state = mjEngine.step(stepReq);
      expect(state?.dynamicPropTransforms).toBeDefined();
      collider.updateDynamicPropTransforms(state!.dynamicPropTransforms!);

      // Now door is raised open: same shot at z=0.75 passes doorway and hits rear wall at x=13.59!
      const openHit = collider.raycast(vec3(11.8, -6.7, 0.75), vec3(1, 0, 0), 2.5);
      expect(openHit).not.toBeNull();
      expect(openHit!.geomName).toBe('red_station_rear_0');
      expect(openHit!.distance).toBeGreaterThan(1.5);
    } finally {
      mjEngine.dispose();
    }
  }, 20000);

  it('wires PhysicsBridge XML fetch + MuJoCo scene-loaded collider automatically into computeBallisticsWorldBounds', async () => {
    const { arenaXml, propsXml } = readArenaXmls('rmuc2027_7v7');
    const robotDir = path.join(ASSETS_ROOT, 'robots', 'wheel_leg');
    const manifest = JSON.parse(fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8'));
    const robotXml = fs.readFileSync(path.join(robotDir, manifest.physicsPath), 'utf8');

    class MockWorker {
      onmessage: ((ev: MessageEvent<MujocoWorkerOutbound>) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: ((ev: MessageEvent) => void) | null = null;
      posted: unknown[] = [];
      postMessage(msg: unknown): void { this.posted.push(msg); }
      terminate(): void { /* noop */ }
    }

    const mockWorker = new MockWorker();
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('arenas/rmuc2027_7v7/physics/mujoco.xml')) return new Response(arenaXml, { status: 200 });
      if (url.endsWith('props.xml')) return new Response(propsXml ?? '', { status: 200 });
      if (url.endsWith('robots/wheel_leg/physics/mujoco.xml')) return new Response(robotXml, { status: 200 });
      return new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 });
    }) as unknown as typeof fetch;

    const bridge = new PhysicsBridge({
      enableWasmWorker: true,
      workerFactory: () => mockWorker as unknown as Worker,
      fetchImpl,
    });

    await bridge.loadArena('rmuc2027_7v7', 3, manifest);
    await bridge.waitForPendingLoad();

    // Even BEFORE worker posts scene-loaded, PhysicsBridge already built & registered the XML collider!
    const registered = getRegisteredArenaBallisticsCollider('rmuc2027_7v7');
    expect(registered).not.toBeNull();
    expect(registered!.geomCount).toBeGreaterThan(1100);

    // computeBallisticsWorldBounds('rmuc2027_7v7') automatically resolves this real collider!
    const bounds = computeBallisticsWorldBounds('rmuc2027_7v7');
    expect(bounds.collider).toBe(registered);

    const engine = new BallisticsEngine();
    const shot = engine.spawnProjectile(3, vec3(-9.2, -5.5, 0.55), vec3(-1, 0, 0), 30, '17mm');
    let minX = shot.position.x;
    for (let i = 0; i < 80; i++) {
      engine.step(0.001, [], bounds);
      const cur = engine.activeProjectiles.find((p) => p.id === shot.id);
      if (cur && cur.position.x < minX) minX = cur.position.x;
    }
    expect(shot.hasImpacted).toBe(true);
    expect(minX).toBeGreaterThan(-10.335);

    bridge.dispose();
    expect(getRegisteredArenaBallisticsCollider('rmuc2027_7v7')).toBeNull();
  });

  it('passes 200-ray randomized Monte Carlo parity test against live MuJoCo WASM mj_ray on rmuc2027_7v7 (< 2 mm error, 0 false misses)', async () => {
    const mjEngine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('rmuc2027_7v7');
      const loaded = await mjEngine.loadScene(req);
      expect(loaded.ok).toBe(true);
      const wasmCollider = ArenaBallisticsCollider.fromSnapshot(loaded.arenaCollider!);
      const xmlCollider = buildArenaColliderFromXml('rmuc2027_7v7', req.arenaXml, req.propsXml);

      // Deterministic PRNG firing rays across the entire 28m x 15m 7V7 arena at combat heights (z in [0.25, 1.8])
      let seed = 20270707;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };

      let compared = 0;
      let hitCount = 0;
      let maxWasmErr = 0;
      let maxXmlErr = 0;

      for (let attempt = 0; attempt < 600 && compared < 200; attempt++) {
        const origin = vec3(
          (rand() * 2 - 1) * 13.5,
          (rand() * 2 - 1) * 7.2,
          0.35 + rand() * 1.45,
        );
        // Avoid spawning inside the local robot near spawn (5.95, -2.2)
        if (Math.hypot(origin.x - 5.95, origin.y + 2.2) < 1.0) continue;

        const yaw = rand() * Math.PI * 2;
        const pitch = (rand() * 2 - 1) * 0.45;
        const dir = vec3(
          Math.cos(pitch) * Math.cos(yaw),
          Math.cos(pitch) * Math.sin(yaw),
          Math.sin(pitch),
        );

        const wasmHit = wasmCollider.raycast(origin, dir, 50);
        // Skip origins that randomly landed strictly inside a solid wall/pillar
        if (wasmHit?.inside) continue;

        const mjHit = mjEngine.castAuthoritativeProjectileRay(origin, dir);
        // Also ignore rays that grazed the spawned robot at (5.95, -2.2)
        if (mjHit.hit) {
          const hitPt = vec3(
            origin.x + dir.x * mjHit.distance,
            origin.y + dir.y * mjHit.distance,
            origin.z + dir.z * mjHit.distance,
          );
          if (Math.hypot(hitPt.x - 5.95, hitPt.y + 2.2) < 0.8 && hitPt.z < 0.8) continue;
        }

        const xmlHit = xmlCollider.raycast(origin, dir, 50);
        if (xmlHit?.inside) continue;

        compared++;
        expect(Boolean(wasmHit), `ray #${compared} wasm hit mismatch`).toBe(mjHit.hit);
        expect(Boolean(xmlHit), `ray #${compared} xml hit mismatch`).toBe(mjHit.hit);
        if (mjHit.hit) {
          hitCount++;
          const wErr = Math.abs(wasmHit!.distance - mjHit.distance);
          const xErr = Math.abs(xmlHit!.distance - mjHit.distance);
          if (wErr > maxWasmErr) maxWasmErr = wErr;
          if (xErr > maxXmlErr) maxXmlErr = xErr;
          expect(wErr, `ray #${compared} wasm vs mj_ray (${wasmHit!.geomName})`).toBeLessThan(0.002);
          expect(xErr, `ray #${compared} xml vs mj_ray (${xmlHit!.geomName})`).toBeLessThan(0.002);
        }
      }

      expect(compared).toBe(200);
      expect(hitCount).toBeGreaterThan(100);
      expect(maxWasmErr).toBeLessThan(0.002);
      expect(maxXmlErr).toBeLessThan(0.002);
    } finally {
      mjEngine.dispose();
    }
  }, 30000);
});
