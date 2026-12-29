import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { describe, expect, it, vi } from 'vitest';
import { RobotLedState, type RenderRobotState } from '@/contracts';
import { AssetModelLoader } from '../AssetModelLoader';
import {
  COL_REAR_GREEN,
  OVERHEAD_BAR_GREEN_HEX,
  OVERHEAD_BAR_HEIGHT_M,
  OVERHEAD_BAR_ROOF_CLEARANCE_M,
  OVERHEAD_BAR_WIDTH_M,
  ROBOT_LED_EMISSIVE,
  RobotVisualRigManager,
  evaluateHealthStripMask,
} from '../RobotVisualRig';
import {
  CORE_ALIGN_GREEN,
  DART_GREEN,
  OUT_OF_COMBAT_GREEN_HEX,
  UNIFIED_GREEN_LED,
} from '../props/arenaPropTextures';
import {
  DEFAULT_BLOOM_THRESHOLD,
  computePeakBloomExcess,
} from '../ThreeJsRenderBackend';

const ASSETS_ROOT = path.resolve(__dirname, '../../../../assets');

function makeRobotState(overrides: Partial<RenderRobotState> = {}): RenderRobotState {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'test_bot',
    stickerNumber: 3,
    position: { x: 0, y: 0, z: 0.2 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    joints: {},
    gimbalYawRad: 0,
    gimbalPitchRad: 0,
    hp: 200,
    maxHp: 200,
    hpRatio: 1,
    respawnProgress: 0,
    ledState: RobotLedState.Normal,
    isLocalPlayer: false,
    isAlive: true,
    ...overrides,
  };
}

interface MockRobotFixture {
  scene: THREE.Scene;
  rig: RobotVisualRigManager;
  templateAtlasTex: THREE.Texture;
  resolveSticker: (num: number, tex: THREE.Texture) => void;
  cleanup: () => void;
}

async function createMockRobotRig(options: {
  webGpu?: boolean;
  profileId?: string;
  baseHeightM?: number;
  bodyHeightM?: number;
  rearLedInverted?: boolean;
  quantizedPlateScale?: number;
}): Promise<MockRobotFixture> {
  const profileId = options.profileId ?? 'test_bot';
  const baseHeightM = options.baseHeightM ?? 0.2;
  const bodyHeightM = options.bodyHeightM ?? 0.568;
  const rearLedInverted = options.rearLedInverted ?? false;
  const plateScale = options.quantizedPlateScale ?? 1.0;

  const templateAtlasTex = new THREE.Texture();
  const root = new THREE.Group();
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];

  const mkBoxNoUv = (sx: number, sy: number, sz: number) => {
    const geo = new THREE.BoxGeometry(sx, sy, sz);
    geo.deleteAttribute('uv');
    geometries.push(geo);
    return geo;
  };

  // Quantized plate mesh (UV-less, mimics KHR_mesh_quantization node scale)
  const plateHolder = new THREE.Group();
  plateHolder.scale.setScalar(plateScale);
  const plateMat = new THREE.MeshStandardMaterial({ name: 'base_link.plate' });
  const plateMesh = new THREE.Mesh(
    mkBoxNoUv(0.4 / plateScale, 0.1 / plateScale, 0.3 / plateScale),
    plateMat,
  );
  plateHolder.add(plateMesh);
  root.add(plateHolder);
  materials.push(plateMat);

  // CNC, motor, rubber, armor_body
  const cncMat = new THREE.MeshStandardMaterial({ name: 'base_link.cnc' });
  const cncMesh = new THREE.Mesh(mkBoxNoUv(0.2, 0.2, 0.2), cncMat);
  const motorMat = new THREE.MeshStandardMaterial({ name: 'wheel.motor' });
  const motorMesh = new THREE.Mesh(mkBoxNoUv(0.1, 0.1, 0.1), motorMat);
  const rubberMat = new THREE.MeshStandardMaterial({ name: 'wheel.rubber' });
  const rubberMesh = new THREE.Mesh(mkBoxNoUv(0.12, 0.12, 0.05), rubberMat);
  const frictionMat = new THREE.MeshStandardMaterial({
    name: 'launcher.rubber', color: 0x000000, map: templateAtlasTex, emissive: 0xff0000,
  });
  root.add(new THREE.Mesh(mkBoxNoUv(0.06, 0.06, 0.02), frictionMat));
  materials.push(frictionMat);
  const armorBodyMat = new THREE.MeshStandardMaterial({ name: 'base_link.armor_body' });
  const armorBodyMesh = new THREE.Mesh(mkBoxNoUv(0.15, 0.12, 0.02), armorBodyMat);
  // Explicit manifest groups take priority over CAD names.
  const housingMat = new THREE.MeshStandardMaterial({ name: 'rear.cnc' });
  const housingMesh = new THREE.Mesh(mkBoxNoUv(0.1, 0.05, 0.06), housingMat);
  const sensorMat = new THREE.MeshStandardMaterial({ name: 'camera.plate', map: templateAtlasTex });
  const sensorMesh = new THREE.Mesh(mkBoxNoUv(0.04, 0.03, 0.02), sensorMat);
  root.add(cncMesh, motorMesh, rubberMesh, armorBodyMesh, housingMesh, sensorMesh);
  materials.push(cncMat, motorMat, rubberMat, armorBodyMat, housingMat, sensorMat);

  // Sticker
  const stickerGeo = new THREE.PlaneGeometry(0.1, 0.1);
  geometries.push(stickerGeo);
  const stickerMat = new THREE.MeshStandardMaterial({
    name: 'base_link.sticker',
    map: templateAtlasTex,
  });
  root.add(new THREE.Mesh(stickerGeo, stickerMat));
  materials.push(stickerMat);

  // Armor LED
  const armorLedGeo = new THREE.BoxGeometry(0.01, 0.06, 0.01);
  geometries.push(armorLedGeo);
  const armorLedMat = new THREE.MeshStandardMaterial({ name: 'base_link.armor_led' });
  root.add(new THREE.Mesh(armorLedGeo, armorLedMat));
  materials.push(armorLedMat);

  // Health bar with explicit -Z..+Z UVs (inverted when rearLedInverted=true, matching real wheel_leg GLB)
  const healthGeo = new THREE.BufferGeometry();
  healthGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [-0.2, 0.1, -0.12, -0.2, 0.1, 0.12, -0.2, 0.12, 0.12, -0.2, 0.12, -0.12],
      3,
    ),
  );
  healthGeo.setAttribute(
    'uv',
    new THREE.Float32BufferAttribute(
      rearLedInverted
        ? [1, 0, 0, 0, 0, 1, 1, 1]
        : [0, 0, 1, 0, 1, 1, 0, 1],
      2,
    ),
  );
  healthGeo.setIndex([0, 1, 2, 0, 2, 3]);
  geometries.push(healthGeo);
  const healthMat = new THREE.MeshStandardMaterial({ name: 'base_link.health_bar' });
  root.add(new THREE.Mesh(healthGeo, healthMat));
  materials.push(healthMat);

  // Aux LED
  const auxGeo = new THREE.BoxGeometry(0.01, 0.01, 0.05);
  geometries.push(auxGeo);
  const auxMat = new THREE.MeshStandardMaterial({ name: 'base_link.aux_led' });
  root.add(new THREE.Mesh(auxGeo, auxMat));
  materials.push(auxMat);

  const stickerResolvers = new Map<number, (tex: THREE.Texture) => void>();
  const mockLoader = {
    loadJson: vi.fn(async (rel: string) => {
      if (rel.endsWith('robot.json')) {
        return {
          profileId,
          standingPose: { baseHeightM, bodyHeightM },
          mounts: { rearLed: { mountLink: 'base_link', inverted: rearLedInverted } },
        };
      }
      return {
        materials: {
          'base_link.plate': { partId: 'base_link', materialGroup: 'plate' },
          'base_link.cnc': { partId: 'base_link', materialGroup: 'cnc' },
          'wheel.motor': { partId: 'wheel', materialGroup: 'motor' },
          'wheel.rubber': { partId: 'wheel', materialGroup: 'rubber' },
          'launcher.rubber': { partId: 'launcher', materialGroup: 'friction_rubber' },
          'base_link.armor_body': { partId: 'base_link', materialGroup: 'armor_body' },
          'rear.cnc': { partId: 'rear', materialGroup: 'led_housing' },
          'camera.plate': { partId: 'camera', materialGroup: 'sensor_body' },
          'base_link.sticker': { partId: 'base_link', materialGroup: 'sticker' },
          'base_link.armor_led': { partId: 'base_link', materialGroup: 'armor_led' },
          'base_link.health_bar': { partId: 'base_link', materialGroup: 'health_bar' },
          'base_link.aux_led': { partId: 'base_link', materialGroup: 'aux_led' },
        },
        links: {},
      };
    }),
    loadGlb: vi.fn(async () => ({ scene: root }) as unknown as GLTF),
    loadText: vi.fn(async () => ''),
    loadTexture: vi.fn(
      (rel: string) =>
        new Promise<THREE.Texture>((resolve) => {
          const match = /\/(\d+)\.png$/.exec(rel);
          if (match) {
            stickerResolvers.set(Number(match[1]), resolve);
          }
        }),
    ),
  } as unknown as AssetModelLoader;

  const scene = new THREE.Scene();
  const rig = new RobotVisualRigManager(mockLoader, scene, options.webGpu, 8);
  await rig.ensureRobotModel(profileId);

  return {
    scene,
    rig,
    templateAtlasTex,
    resolveSticker: (num: number, tex: THREE.Texture) => {
      stickerResolvers.get(num)?.(tex);
    },
    cleanup: () => {
      rig.dispose();
      templateAtlasTex.dispose();
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
    },
  };
}

function findRobotMaterial(
  scene: THREE.Scene,
  robotId: number,
  name: string,
): THREE.MeshStandardMaterial {
  const root = scene.getObjectByName(`Robot_${robotId}`);
  if (!root) throw new Error(`Robot_${robotId} not found`);
  let found: THREE.MeshStandardMaterial | null = null;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.material instanceof THREE.MeshStandardMaterial) {
      if (obj.material.name === name) found = obj.material;
    }
  });
  if (!found) throw new Error(`Material ${name} not found on Robot_${robotId}`);
  return found;
}

function findRobotMesh(scene: THREE.Scene, robotId: number, matName: string): THREE.Mesh {
  const root = scene.getObjectByName(`Robot_${robotId}`);
  if (!root) throw new Error(`Robot_${robotId} not found`);
  let found: THREE.Mesh | null = null;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.material instanceof THREE.MeshStandardMaterial) {
      if (obj.material.name === matName) found = obj;
    }
  });
  if (!found) throw new Error(`Mesh with material ${matName} not found on Robot_${robotId}`);
  return found;
}

describe('RobotVisualRig parity with native render & real RMUC robot photos', () => {
  it('restrains gameplay LED emissive overdrive to prevent red/blue bloom washout while preserving aimbot visibility', async () => {
    // Gameplay LED drives stay above peak bloom threshold (1.85) for crisp studio glow,
    // yet strictly restrained (<= 4.5) so bloom excess is >4.5x lower than old 9.0/12.0 blowout!
    expect(ROBOT_LED_EMISSIVE.gameplay.armor).toBeGreaterThan(DEFAULT_BLOOM_THRESHOLD);
    expect(ROBOT_LED_EMISSIVE.gameplay.armor).toBeLessThanOrEqual(4.5);
    expect(ROBOT_LED_EMISSIVE.gameplay.healthBar).toBeGreaterThan(DEFAULT_BLOOM_THRESHOLD);
    expect(ROBOT_LED_EMISSIVE.gameplay.healthBar).toBeLessThanOrEqual(3.8);
    expect(ROBOT_LED_EMISSIVE.gameplay.aux).toBeGreaterThan(DEFAULT_BLOOM_THRESHOLD);
    expect(ROBOT_LED_EMISSIVE.gameplay.aux).toBeLessThanOrEqual(3.8);

    const [newBarExcess] = computePeakBloomExcess(
      ROBOT_LED_EMISSIVE.gameplay.healthBar,
      0.006 * ROBOT_LED_EMISSIVE.gameplay.healthBar,
      0.002 * ROBOT_LED_EMISSIVE.gameplay.healthBar,
      DEFAULT_BLOOM_THRESHOLD,
    );
    const [oldBarExcess] = computePeakBloomExcess(9.0, 0.054, 0.018, DEFAULT_BLOOM_THRESHOLD);
    expect(newBarExcess).toBeGreaterThan(0.5);
    expect(newBarExcess).toBeLessThan(oldBarExcess / 4.5);

    const fixture = await createMockRobotRig({});
    try {
      fixture.rig.syncRobots([makeRobotState()], 1000, true, 2, false);
      const armorMat = findRobotMaterial(fixture.scene, 3, 'base_link.armor_led');
      const healthMat = findRobotMaterial(fixture.scene, 3, 'base_link.health_bar');
      const auxMat = findRobotMaterial(fixture.scene, 3, 'base_link.aux_led');

      expect(armorMat.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.armor, 4);
      expect(healthMat.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.healthBar, 4);
      expect(auxMat.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.aux, 4);
      // Unlit regions of health_bar stay dark smoked acrylic (not tinted red!)
      expect(healthMat.color.r).toBeLessThan(0.05);
      // Anti-z-fighting + FrontSide culling on all LED lenses
      for (const m of [armorMat, healthMat, auxMat]) {
        expect(m.side).toBe(THREE.FrontSide);
        expect(m.polygonOffset).toBe(true);
      }

      // Aimbot low-exposure preview boosts cleanly while bloom is disabled
      fixture.rig.syncRobots([makeRobotState()], 1100, true, 1, true);
      expect(armorMat.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.aimbotPreview.armor, 4);
      expect(healthMat.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.aimbotPreview.healthBar, 4);
      expect(auxMat.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.aimbotPreview.aux, 4);
    } finally {
      fixture.cleanup();
    }
  });

  it('implements all 10 mutually exclusive LI01 light bar states 1:1 with native render (ZERO yellow blinking)', async () => {
    const fixture = await createMockRobotRig({});
    try {
      const sync = (patch: Partial<RenderRobotState>, timeMs = 1000) => {
        fixture.rig.syncRobots([makeRobotState(patch)], timeMs, true, 2, false);
        return {
          armor: findRobotMaterial(fixture.scene, 3, 'base_link.armor_led'),
          bar: findRobotMaterial(fixture.scene, 3, 'base_link.health_bar'),
          aux: findRobotMaterial(fixture.scene, 3, 'base_link.aux_led'),
        };
      };

      const isYellow = (c: THREE.Color) => c.r > 0.95 && c.g > 0.65 && c.g < 0.74 && c.b < 0.02;
      const isGreen = (c: THREE.Color) =>
        Math.abs(c.r - UNIFIED_GREEN_LED.r) < 0.005 &&
        Math.abs(c.g - UNIFIED_GREEN_LED.g) < 0.005 &&
        Math.abs(c.b - UNIFIED_GREEN_LED.b) < 0.005;
      const isRed = (c: THREE.Color) => c.r > 0.95 && c.g < 0.02 && c.b < 0.02;
      const isBlue = (c: THREE.Color) => c.r < 0.02 && c.g < 0.08 && c.b > 0.95;
      const isWhite = (c: THREE.Color) => c.r > 0.95 && c.g > 0.95 && c.b > 0.95;

      // 1. Normal (Red & Blue team)
      let m = sync({ team: 'red', ledState: RobotLedState.Normal, hpRatio: 0.75 });
      expect(isRed(m.armor.emissive)).toBe(true);
      expect(isRed(m.bar.emissive)).toBe(true);
      expect(isRed(m.aux.emissive)).toBe(true);
      expect(m.bar.emissiveIntensity).toBeGreaterThan(0);

      m = sync({ team: 'blue', ledState: RobotLedState.Normal, hpRatio: 0.75 });
      expect(isBlue(m.armor.emissive)).toBe(true);
      expect(isBlue(m.bar.emissive)).toBe(true);
      expect(isBlue(m.aux.emissive)).toBe(true);

      // 2. Buff: symmetric team HP bar + 4 Hz WHITE aux flash (duty cycle < 0.55)
      m = sync({ team: 'blue', ledState: RobotLedState.Buff, hpRatio: 0.6 }, 50); // phase = 0.20 < 0.55 -> ON
      expect(isBlue(m.armor.emissive)).toBe(true);
      expect(isBlue(m.bar.emissive)).toBe(true);
      expect(isWhite(m.aux.emissive)).toBe(true);
      expect(m.aux.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.auxWhite, 4);

      m = sync({ team: 'blue', ledState: RobotLedState.Buff, hpRatio: 0.6 }, 180); // phase = 0.72 >= 0.55 -> OFF
      expect(m.aux.emissiveIntensity).toBe(0);
      expect(isBlue(m.bar.emissive)).toBe(true);

      // 3. Invulnerable: symmetric team HP bar + 8 Hz WHITE aux flash (NOT cyan!)
      m = sync({ team: 'red', ledState: RobotLedState.Invulnerable, hpRatio: 0.8 }, 30); // phase = 0.24 < 0.55 -> ON
      expect(isRed(m.bar.emissive)).toBe(true);
      expect(isWhite(m.aux.emissive)).toBe(true);
      expect(m.aux.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.auxWhite, 4);

      m = sync({ team: 'red', ledState: RobotLedState.Invulnerable, hpRatio: 0.8 }, 90); // phase = 0.72 >= 0.55 -> OFF
      expect(m.aux.emissiveIntensity).toBe(0);
      expect(isRed(m.bar.emissive)).toBe(true);

      // 4. CriticalOffline: armor OFF, main + aux FULL SOLID YELLOW across all timestamps (ZERO blinking!)
      for (const tMs of [0, 50, 125, 250, 400, 650, 900]) {
        m = sync({ ledState: RobotLedState.CriticalOffline, hpRatio: 0.3 }, tMs);
        expect(m.armor.emissiveIntensity).toBe(0);
        expect(isYellow(m.bar.emissive)).toBe(true);
        expect(isYellow(m.aux.emissive)).toBe(true);
        expect(m.bar.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.healthBar, 4);
        expect(m.aux.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.aux, 4);
      }

      // 5. Off: everything OFF
      m = sync({ ledState: RobotLedState.Off, isAlive: false, hpRatio: 0 });
      expect(m.armor.emissiveIntensity).toBe(0);
      expect(m.bar.emissiveIntensity).toBe(0);
      expect(m.aux.emissiveIntensity).toBe(0);

      // 6. Warning: main bar stays TEAM COLOR, ONLY aux is SOLID YELLOW (ZERO blinking!)
      for (const tMs of [0, 75, 166, 333, 550, 820]) {
        m = sync({ team: 'red', ledState: RobotLedState.Warning, hpRatio: 0.5 }, tMs);
        expect(isRed(m.armor.emissive)).toBe(true);
        expect(isRed(m.bar.emissive)).toBe(true);
        expect(isYellow(m.aux.emissive)).toBe(true);
        expect(m.aux.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.aux, 4);
      }

      // 7. Healing (< 100% HP): green sweeping bar + solid green aux
      m = sync({ team: 'red', ledState: RobotLedState.Healing, hpRatio: 0.55 }, 500);
      expect(isRed(m.armor.emissive)).toBe(true);
      expect(isGreen(m.bar.emissive)).toBe(true);
      expect(isGreen(m.aux.emissive)).toBe(true);
      expect(m.bar.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.healingWavePeak, 4);

      // 8. Healing (100% full HP supply): full steady green bar (no sweep boost) + solid green aux
      m = sync({ team: 'red', ledState: RobotLedState.Healing, hpRatio: 1.0 }, 500);
      expect(isGreen(m.bar.emissive)).toBe(true);
      expect(isGreen(m.aux.emissive)).toBe(true);
      expect(m.bar.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.healthBar, 4);

      // 9. Respawning: armor OFF, green progress bar + solid green aux
      m = sync({
        team: 'red',
        ledState: RobotLedState.Respawning,
        isAlive: false,
        hpRatio: 0,
        respawnProgress: 0.45,
      });
      expect(m.armor.emissiveIntensity).toBe(0);
      expect(isGreen(m.bar.emissive)).toBe(true);
      expect(isGreen(m.aux.emissive)).toBe(true);
      expect(m.bar.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.healthBar, 4);

      // 10. Penalty: main + aux FULL SOLID YELLOW across all timestamps (ZERO blinking!)
      for (const tMs of [0, 62, 125, 250, 500, 875]) {
        m = sync({ team: 'blue', ledState: RobotLedState.Penalty, isAlive: true, hpRatio: 0.4 }, tMs);
        expect(isBlue(m.armor.emissive)).toBe(true);
        expect(isYellow(m.bar.emissive)).toBe(true);
        expect(isYellow(m.aux.emissive)).toBe(true);
        expect(m.bar.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.healthBar, 4);
        expect(m.aux.emissiveIntensity).toBeCloseTo(ROBOT_LED_EMISSIVE.gameplay.aux, 4);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('matches wheel_leg (inverted) and tunnel_sentry (upright) LI01 continuous strip math & real manifests', () => {
    const wheelManifest = JSON.parse(
      fs.readFileSync(path.join(ASSETS_ROOT, 'robots/wheel_leg/robot.json'), 'utf8'),
    ) as { mounts: { rearLed: { mountLink: string; inverted: boolean } } };
    const tunnelManifest = JSON.parse(
      fs.readFileSync(path.join(ASSETS_ROOT, 'robots/tunnel_sentry/robot.json'), 'utf8'),
    ) as { mounts: { rearLed: { mountLink: string; inverted: boolean } } };

    expect(wheelManifest.mounts.rearLed.mountLink).toBe('base_link');
    expect(wheelManifest.mounts.rearLed.inverted).toBe(true);
    expect(tunnelManifest.mounts.rearLed.mountLink).toBe('yaw1_link');
    expect(tunnelManifest.mounts.rearLed.inverted).toBe(false);

    // Continuous left-anchored unidirectional HP at 50% (shrinks right-to-left like a progress bar)
    // Upright (tunnel_sentry, uvReversed=false) keeps u in [0, 0.5] lit (-Z root anchored)
    expect(evaluateHealthStripMask(0.05, 0.5, -1, false, false)).toBeCloseTo(1, 4);
    expect(evaluateHealthStripMask(0.45, 0.5, -1, false, false)).toBeCloseTo(1, 4);
    expect(evaluateHealthStripMask(0.55, 0.5, -1, false, false)).toBe(0);
    expect(evaluateHealthStripMask(0.95, 0.5, -1, false, false)).toBe(0);
    // Inverted (wheel_leg, uvReversed=true) keeps u in [0.5, 1.0] lit (which is ALSO -Z left root in 3D)
    expect(evaluateHealthStripMask(0.95, 0.5, -1, false, true)).toBeCloseTo(1, 4);
    expect(evaluateHealthStripMask(0.55, 0.5, -1, false, true)).toBeCloseTo(1, 4);
    expect(evaluateHealthStripMask(0.45, 0.5, -1, false, true)).toBe(0);
    expect(evaluateHealthStripMask(0.05, 0.5, -1, false, true)).toBe(0);

    // Full-HP Healing supply (fraction = 1.0, wavePhase = -1): 100% solid across entire strip
    for (const u of [0.05, 0.25, 0.5, 0.75, 0.95]) {
      expect(evaluateHealthStripMask(u, 1.0, -1, true, false)).toBe(1);
      expect(evaluateHealthStripMask(u, 1.0, -1, true, true)).toBe(1);
    }

    // Unidirectional Respawning / Healing at 40%:
    // Upright (tunnel_sentry, uvReversed=false) fills u in [0, 0.4] (-Z -> +Z)
    expect(evaluateHealthStripMask(0.2, 0.4, -1, true, false)).toBeCloseTo(1, 4);
    expect(evaluateHealthStripMask(0.8, 0.4, -1, true, false)).toBe(0);
    // Inverted (wheel_leg, uvReversed=true) fills u in [0.6, 1.0] (which is ALSO -Z -> +Z in 3D!)
    expect(evaluateHealthStripMask(0.8, 0.4, -1, true, true)).toBeCloseTo(1, 4);
    expect(evaluateHealthStripMask(0.2, 0.4, -1, true, true)).toBe(0);

    // Partial-HP Healing wave modulates brightness smoothly inside lit region
    const waveSamples = [0.05, 0.15, 0.25, 0.35, 0.45].map((u) =>
      evaluateHealthStripMask(u, 0.6, 0.35, true, false),
    );
    expect(Math.max(...waveSamples)).toBeGreaterThan(0.85);
    expect(Math.min(...waveSamples)).toBeLessThan(0.5);
    expect(Math.min(...waveSamples)).toBeGreaterThan(0.25);
  });

  it('keeps overhead 3D HP bars compact, snugly low above roof (0.10–0.15 m), unified to #1CE08A green, hidden for local self and industrial camera', async () => {
    expect(OVERHEAD_BAR_ROOF_CLEARANCE_M).toBeGreaterThanOrEqual(0.10);
    expect(OVERHEAD_BAR_ROOF_CLEARANCE_M).toBeLessThanOrEqual(0.15);
    expect(OVERHEAD_BAR_WIDTH_M).toBeLessThanOrEqual(0.34);
    expect(OVERHEAD_BAR_HEIGHT_M).toBeLessThanOrEqual(0.068);
    expect(OVERHEAD_BAR_WIDTH_M / OVERHEAD_BAR_HEIGHT_M).toBeCloseTo(5.0, 2);

    // Unified `已脱战` (#1CE08A) green across overhead bar, robot LI01 strip, and arena prop green LEDs
    expect(OUT_OF_COMBAT_GREEN_HEX).toBe('#1CE08A');
    expect(OVERHEAD_BAR_GREEN_HEX).toBe('#1CE08A');
    const expectedLinear = new THREE.Color('#1CE08A');
    expectedLinear.multiplyScalar(1 / expectedLinear.g);
    for (const greenLed of [COL_REAR_GREEN, UNIFIED_GREEN_LED, DART_GREEN, CORE_ALIGN_GREEN]) {
      expect(greenLed.r).toBeCloseTo(expectedLinear.r, 4);
      expect(greenLed.g).toBeCloseTo(1.0, 4);
      expect(greenLed.b).toBeCloseTo(expectedLinear.b, 4);
    }

    const wheelFixture = await createMockRobotRig({
      profileId: 'wheel_leg',
      baseHeightM: 0.2,
      bodyHeightM: 0.568,
      rearLedInverted: true,
    });

    try {
      const localSelf = makeRobotState({
        robotId: 3,
        profileId: 'wheel_leg',
        isLocalPlayer: true,
      });
      const enemy = makeRobotState({
        robotId: 103,
        team: 'blue',
        profileId: 'wheel_leg',
        isLocalPlayer: false,
      });

      // TPV with overhead bars enabled: local self hidden, enemy visible at roof (0.368) + 0.12 = 0.488 m
      wheelFixture.rig.syncRobots([localSelf, enemy], 1000, true, 2, false);
      const selfBar = wheelFixture.scene
        .getObjectByName('Robot_3')!
        .getObjectByName('RobotOverheadHealthBar') as THREE.Sprite;
      const enemyBar = wheelFixture.scene
        .getObjectByName('Robot_103')!
        .getObjectByName('RobotOverheadHealthBar') as THREE.Sprite;

      expect(selfBar.visible).toBe(false);
      expect(enemyBar.visible).toBe(true);
      expect(enemyBar.userData.excludeFromIndustrialCamera).toBe(true);
      expect(enemyBar.scale.x).toBeCloseTo(OVERHEAD_BAR_WIDTH_M, 4);
      expect(enemyBar.scale.y).toBeCloseTo(OVERHEAD_BAR_HEIGHT_M, 4);
      expect((enemyBar.material as THREE.SpriteMaterial).depthTest).toBe(true);
      expect((enemyBar.material as THREE.SpriteMaterial).depthWrite).toBe(false);
      expect((enemyBar.material as THREE.SpriteMaterial).toneMapped).toBe(false);

      const expectedLocalY = 0.568 - 0.2 + OVERHEAD_BAR_ROOF_CLEARANCE_M;
      expect(enemyBar.position.y).toBeCloseTo(expectedLocalY, 4);
      const clearanceAboveRoof = enemyBar.position.y - (0.568 - 0.2);
      expect(clearanceAboveRoof).toBeGreaterThanOrEqual(0.10);
      expect(clearanceAboveRoof).toBeLessThanOrEqual(0.15);
      // Bottom edge clearance above roof stays snugly aligned with native render (0.082 m)
      const bottomEdgeAboveRoof = clearanceAboveRoof - enemyBar.scale.y * 0.5;
      expect(bottomEdgeAboveRoof).toBeGreaterThanOrEqual(0.07);
      expect(bottomEdgeAboveRoof).toBeLessThanOrEqual(0.10);

      // Industrial camera preview (`previewAimbotCamera = true`): MUST hide ALL overhead bars (even enemies!)
      wheelFixture.rig.syncRobots([localSelf, enemy], 1100, true, 1, true);
      expect(selfBar.visible).toBe(false);
      expect(enemyBar.visible).toBe(false);

      // Explicit industrial-camera suppression hook also hides enemy bar immediately
      wheelFixture.rig.syncRobots([localSelf, enemy], 1200, true, 2, false);
      expect(enemyBar.visible).toBe(true);
      wheelFixture.rig.setOverheadBarsSuppressed(true);
      expect(enemyBar.visible).toBe(false);
      wheelFixture.rig.syncRobots([localSelf, enemy], 1300, true, 2, false);
      expect(enemyBar.visible).toBe(false);
      wheelFixture.rig.setOverheadBarsSuppressed(false);
      wheelFixture.rig.syncRobots([localSelf, enemy], 1400, true, 2, false);
      expect(enemyBar.visible).toBe(true);
    } finally {
      wheelFixture.cleanup();
    }
  });

  it.each([false, true])('applies saved CNC to stock only and preserves fixed hardware and lamps (WebGPU=%s)', async (webGpu) => {
    const fixture = await createMockRobotRig({ webGpu });
    try {
      fixture.rig.setSurfaceFinishes('amber', 'raw');
      fixture.rig.syncRobots([makeRobotState()], 1000, true, 2, false);
      const get = (name: string) => findRobotMaterial(fixture.scene, 3, name);
      const fixed = ['wheel.motor', 'base_link.armor_body', 'rear.cnc', 'camera.plate'].map(get);
      const tread = get('wheel.rubber'), roller = get('launcher.rubber');
      expect(tread.color.toArray()).toEqual([0.015, 0.017, 0.021]);
      expect(roller.color.toArray()).toEqual([0.80, 0.80, 0.80]);
      for (const rubber of [tread, roller]) {
        expect(rubber.roughness).toBe(0.90);
        expect(rubber.metalness).toBe(0);
        expect(rubber.emissive.getHex()).toBe(0);
        expect(rubber.map).toBeNull();
      }
      const special = ['wheel.rubber', 'launcher.rubber', 'base_link.sticker', 'base_link.armor_led',
        'base_link.health_bar', 'base_link.aux_led'].map(get);
      const appearance = (mat: THREE.MeshStandardMaterial) => [
        ...mat.color.toArray(), ...mat.emissive.toArray(), mat.emissiveIntensity, mat.metalness,
        mat.roughness, mat.envMapIntensity, mat.map?.uuid, mat.normalMap?.uuid, mat.emissiveMap?.uuid,
      ];
      const original = special.map(appearance);
      for (const plate of ['amber', 'green', 'carbon', 'matte'] as const) {
        for (const cnc of ['raw', 'anodized'] as const) {
          fixture.rig.setSurfaceFinishes(plate, cnc);
          expect(get('base_link.cnc').color.r).toBe(cnc === 'raw' ? 0.68 : 0.036);
          for (const hardware of fixed) {
            expect(hardware.color.toArray()).toEqual([0.036, 0.042, 0.050]);
            expect(hardware.roughness).toBe(0.34);
            expect(hardware.metalness).toBe(0.78);
            expect(hardware.map).toBeNull();
          }
          expect(special.map(appearance)).toEqual(original);
        }
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('calibrates robot PBR finishes, quantized carbon UV density, envMap binding, and sticker atlas slicing without leaks', async () => {
    const quantizedFixture = await createMockRobotRig({
      profileId: 'quantized_bot',
      quantizedPlateScale: 0.25,
    });
    const unscaledFixture = await createMockRobotRig({
      profileId: 'unscaled_bot',
      quantizedPlateScale: 1.0,
    });

    const envTex = new THREE.Texture();
    const dedicatedTex3 = new THREE.Texture();

    try {
      quantizedFixture.rig.setEnvironment(envTex);
      quantizedFixture.rig.syncRobots(
        [makeRobotState({ robotId: 3, profileId: 'quantized_bot', stickerNumber: 3 })],
        1000,
        false,
        3,
        false,
      );
      unscaledFixture.rig.syncRobots(
        [makeRobotState({ robotId: 3, profileId: 'unscaled_bot', stickerNumber: 3 })],
        1000,
        false,
        3,
        false,
      );

      // Quantized 0.25-scale plate MUST produce identical physical UV span as unscaled 1.0 plate
      const qPlateUv = findRobotMesh(quantizedFixture.scene, 3, 'base_link.plate').geometry.getAttribute('uv');
      const uPlateUv = findRobotMesh(unscaledFixture.scene, 3, 'base_link.plate').geometry.getAttribute('uv');
      let qMaxU = -Infinity;
      let uMaxU = -Infinity;
      for (let i = 0; i < qPlateUv.count; i++) qMaxU = Math.max(qMaxU, qPlateUv.getX(i));
      for (let i = 0; i < uPlateUv.count; i++) uMaxU = Math.max(uMaxU, uPlateUv.getX(i));
      expect(qMaxU).toBeCloseTo(uMaxU, 3);

      // Verify calibrated PBR finishes & explicit envMap on ALL robot materials (including unlit diffusers)
      const plateMat = findRobotMaterial(quantizedFixture.scene, 3, 'base_link.plate');
      const cncMat = findRobotMaterial(quantizedFixture.scene, 3, 'base_link.cnc');
      const motorMat = findRobotMaterial(quantizedFixture.scene, 3, 'wheel.motor');
      const rubberMat = findRobotMaterial(quantizedFixture.scene, 3, 'wheel.rubber');
      const armorBodyMat = findRobotMaterial(quantizedFixture.scene, 3, 'base_link.armor_body');
      const housingMat = findRobotMaterial(quantizedFixture.scene, 3, 'rear.cnc');
      const sensorMat = findRobotMaterial(quantizedFixture.scene, 3, 'camera.plate');
      const stickerMat = findRobotMaterial(quantizedFixture.scene, 3, 'base_link.sticker');
      const armorLedMat = findRobotMaterial(quantizedFixture.scene, 3, 'base_link.armor_led');

      const hardware = [motorMat, armorBodyMat, housingMat, sensorMat];
      for (const m of [plateMat, cncMat, rubberMat, ...hardware, stickerMat, armorLedMat]) {
        expect(m.envMap).toBe(envTex);
      }
      // Deep matte-satin black carbon weave with restrained studio IBL (zero pale-grey washout!)
      expect(plateMat.color.r).toBeCloseTo(0.025, 3);
      expect(plateMat.envMapIntensity).toBeCloseTo(0.22, 3);
      expect(plateMat.envMapIntensity).toBeLessThanOrEqual(0.32);
      expect(plateMat.normalMap).not.toBeNull();
      expect(plateMat.roughnessMap).not.toBeNull();

      // Matte plate finish switch stays deep charcoal with low IBL sheen
      quantizedFixture.rig.setSurfaceFinishes('matte', 'anodized');
      expect(plateMat.color.r).toBeCloseTo(0.017, 3);
      expect(plateMat.envMapIntensity).toBeLessThanOrEqual(0.22);
      expect(plateMat.map).toBeNull();
      expect(plateMat.normalMap).toBeNull();

      // Anodized dark black -> Raw brushed silver CNC switch (stark metallic contrast, never chalk-white)
      expect(cncMat.color.r).toBeCloseTo(0.036, 3);
      expect(cncMat.metalness).toBeGreaterThanOrEqual(0.65);
      expect(cncMat.envMapIntensity).toBeCloseTo(0.32, 3);
      expect(cncMat.envMapIntensity).toBeLessThanOrEqual(0.36);
      for (const part of hardware) {
        expect(part.color.equals(cncMat.color)).toBe(true);
        expect(part.normalMap).toBe(cncMat.normalMap);
        expect(part.roughnessMap).toBe(cncMat.roughnessMap);
        expect(findRobotMesh(quantizedFixture.scene, 3, part.name).geometry.getAttribute('uv')).toBeDefined();
      }

      quantizedFixture.rig.setSurfaceFinishes('carbon', 'raw');
      expect(cncMat.color.r).toBeCloseTo(0.68, 2);
      expect(cncMat.metalness).toBeGreaterThanOrEqual(0.88);
      expect(cncMat.envMapIntensity).toBeCloseTo(0.48, 3);
      expect(cncMat.envMapIntensity).toBeLessThanOrEqual(0.52);
      // Brushed silver CNC must starkly pop (>= 15x albedo) against deep black carbon & armor
      expect(cncMat.color.r / plateMat.color.r).toBeGreaterThan(15);

      for (const part of hardware) {
        expect(part.color.toArray()).toEqual([0.036, 0.042, 0.050]);
        expect(part.metalness).toBe(0.78);
        expect(part.roughness).toBe(0.34);
        expect(part.normalScale.toArray()).toEqual([0.18, 0.18]);
        expect(part.envMapIntensity).toBe(0.32);
      }

      expect(rubberMat.color.r).toBeCloseTo(0.015, 3);
      expect(rubberMat.roughness).toBeGreaterThanOrEqual(0.85);
      expect(rubberMat.envMapIntensity).toBeCloseTo(0.08, 3);
      expect(rubberMat.envMapIntensity).toBeLessThanOrEqual(0.16);

      // Unlit LED diffuser lens stays dark smoked acrylic (no milky grey IBL glare)
      expect(armorLedMat.envMapIntensity).toBeLessThanOrEqual(0.28);

      // Sticker sharpness, anti-z-fighting, and dedicated -> pending-number atlas fallback safety
      expect(stickerMat.polygonOffset).toBe(true);
      expect(stickerMat.side).toBe(THREE.FrontSide);
      expect(stickerMat.map!.wrapS).toBe(THREE.ClampToEdgeWrapping);

      // Swap to dedicated #3 texture, then switch to pending #7 -> MUST slice original 6-col atlas, NOT dedicatedTex3!
      quantizedFixture.resolveSticker(3, dedicatedTex3);
      await new Promise((r) => setTimeout(r, 10));
      quantizedFixture.rig.syncRobots(
        [makeRobotState({ robotId: 3, profileId: 'quantized_bot', stickerNumber: 3 })],
        1100,
        false,
        3,
        false,
      );
      expect(stickerMat.map).toBe(dedicatedTex3);

      quantizedFixture.rig.syncRobots(
        [makeRobotState({ robotId: 3, profileId: 'quantized_bot', stickerNumber: 7 })],
        1200,
        false,
        3,
        false,
      );
      const slice7 = stickerMat.map!;
      expect(slice7).not.toBe(dedicatedTex3);
      expect(slice7).not.toBe(quantizedFixture.templateAtlasTex);
      expect(slice7.repeat.x).toBeCloseTo(0.984 / 6, 4);
      expect(slice7.offset.x).toBeCloseTo((5 + 0.008) / 6, 4);

      let slice7Disposed = false;
      slice7.addEventListener('dispose', () => {
        slice7Disposed = true;
      });
      quantizedFixture.rig.syncRobots([], 1300, false, 3, false);
      expect(slice7Disposed).toBe(true);
    } finally {
      quantizedFixture.cleanup();
      unscaledFixture.cleanup();
      envTex.dispose();
      dedicatedTex3.dispose();
    }
  });
});
