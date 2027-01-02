import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { describe, expect, it, vi } from 'vitest';
import { robotBodyPaths, robotBodyXml } from './robotBodyFixture';
import { RobotLedState, type RenderRobotState } from '@/contracts';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { assembleRenderRobots } from '@/sim/sessionFrameAssembler';
import type { PhysicsRobotState } from '@/sim/types';
import { AssetModelLoader } from '../AssetModelLoader';
import { prepareInteractivePropLightTarget } from '../props/arenaPropSetup';
import { updateHpDataStrip } from '../props/arenaPropTextures';
import { RobotVisualRigManager, evaluateHealthStripMask } from '../RobotVisualRig';

const ASSETS_ROOT = path.resolve(__dirname, '../../../../assets');

function makeRobotState(overrides: Partial<RenderRobotState> = {}): RenderRobotState {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    armorNumber: 3,
    position: { x: 0, y: 0, z: 0.2 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    joints: {},
    gimbalYawRad: 0,
    gimbalPitchRad: 0,
    hp: 200,
    maxHp: 200,
    hpRatio: 1,
    heatRatio: 0,
    isHeatLocked: false,
    respawnProgress: 0,
    ledState: RobotLedState.Normal,
    isLocalPlayer: false,
    isAlive: true,
    ...overrides,
  };
}

async function createHealthBarRigFixture(options: {
  profileId?: string;
  rearLedInverted?: boolean;
  isWebGpu?: boolean;
  healthBarUvs?: 'full' | 'cropped' | 'v-only' | 'missing';
  attachDummyMaps?: boolean;
}) {
  const profileId = options.profileId ?? 'wheel_leg';
  const rearLedInverted = options.rearLedInverted ?? false;
  const uvMode = options.healthBarUvs ?? 'full';
  const dummyTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);

  const root = new THREE.Group();
  const healthGeo = new THREE.BufferGeometry();
  healthGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [-0.2, 0.1, -0.4, -0.2, 0.1, 0.4, -0.2, 0.12, 0.4, -0.2, 0.12, -0.4],
      3,
    ),
  );
  if (uvMode === 'full') {
    healthGeo.setAttribute(
      'uv',
      new THREE.Float32BufferAttribute(
        rearLedInverted ? [1, 0, 0, 0, 0, 1, 1, 1] : [0, 0, 1, 0, 1, 1, 0, 1],
        2,
      ),
    );
  } else if (uvMode === 'cropped') {
    // Degenerate cropped UVs only spanning [0.3, 0.7] along u
    healthGeo.setAttribute(
      'uv',
      new THREE.Float32BufferAttribute([0.3, 0, 0.7, 0, 0.7, 1, 0.3, 1], 2),
    );
  } else if (uvMode === 'v-only') {
    // Constant u=0.5, only v varies
    healthGeo.setAttribute(
      'uv',
      new THREE.Float32BufferAttribute([0.5, 0, 0.5, 0, 0.5, 1, 0.5, 1], 2),
    );
  }
  healthGeo.setIndex([0, 1, 2, 0, 2, 3]);

  const healthMat = new THREE.MeshStandardMaterial({
    name: 'base_link.health_bar',
    ...(options.attachDummyMaps
      ? { map: dummyTex, roughnessMap: dummyTex, metalnessMap: dummyTex }
      : {}),
  });
  const healthMesh = new THREE.Mesh(healthGeo, healthMat);
  healthMesh.name = 'base_link_health_bar';
  root.add(healthMesh);

  const mockLoader = {
    loadJson: vi.fn(async (rel: string) => {
      if (rel.endsWith('robot.json')) {
        return {
          profileId,
          ...robotBodyPaths,
          standingPose: { baseHeightM: 0.2, bodyHeightM: 0.568, collisionRadiusM: 0.3 },
          mounts: { rearLed: { mountLink: 'base_link', inverted: rearLedInverted } },
        };
      }
      return {
        profileId,
        materials: {
          'base_link.health_bar': { partId: 'base_link', materialGroup: 'health_bar' },
        },
        links: {},
      };
    }),
    loadGlb: vi.fn(async () => ({ scene: root }) as unknown as GLTF),
    loadText: vi.fn(async () => robotBodyXml),
    loadTexture: vi.fn(async () => new THREE.Texture()),
  } as unknown as AssetModelLoader;

  const scene = new THREE.Scene();
  const rig = new RobotVisualRigManager(mockLoader, scene, Boolean(options.isWebGpu), 4);
  await rig.ensureRobotModel(profileId);

  return {
    scene,
    rig,
    dummyTex,
    cleanup: () => {
      rig.dispose();
      healthGeo.dispose();
      healthMat.dispose();
      dummyTex.dispose();
    },
  };
}

function getHealthBarMatAndMesh(scene: THREE.Scene, robotId: number) {
  const group = scene.getObjectByName(`Robot_${robotId}`);
  if (!group) throw new Error(`Missing Robot_${robotId}`);
  let foundMesh: THREE.Mesh | null = null;
  let foundMat: THREE.MeshStandardMaterial | null = null;
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.material instanceof THREE.MeshStandardMaterial) {
      if (obj.material.name === 'base_link.health_bar') {
        foundMesh = obj;
        foundMat = obj.material;
      }
    }
  });
  if (!foundMesh || !foundMat) throw new Error(`Missing health_bar on Robot_${robotId}`);
  return { mesh: foundMesh as THREE.Mesh, mat: foundMat as THREE.MeshStandardMaterial };
}

function sampleRowBytes(tex: THREE.DataTexture): number[] {
  const data = tex.image.data as Uint8Array;
  const w = tex.image.width;
  const row: number[] = [];
  for (let x = 0; x < w; x++) {
    row.push(data[x * 4]);
  }
  return row;
}

describe('Multiplayer Red vs Blue Health Bar Full-Strip Coverage & WebGPU Isolation Parity', () => {
  it('renders identical 100% end-to-end LI01 strip coverage and symmetric 50% coverage for Red and Blue in solo and multiplayer without WebGPU texture/cache-key aliasing', async () => {
    for (const [profileId, rearLedInverted] of [
      ['wheel_leg', true],
      ['tunnel_sentry', false],
    ] as const) {
      const fixture = await createHealthBarRigFixture({
        profileId,
        rearLedInverted,
        isWebGpu: true,
        attachDummyMaps: true,
      });
      const envTex = new THREE.Texture();
      fixture.rig.setEnvironment(envTex);

      try {
        const redFull = makeRobotState({
          robotId: 3,
          team: 'red',
          profileId,
          armorNumber: 3,
          hp: 200,
          maxHp: 200,
          hpRatio: 1.0,
          isLocalPlayer: true,
        });
        const blueFull = makeRobotState({
          robotId: 103,
          team: 'blue',
          profileId,
          armorNumber: 3,
          hp: 200,
          maxHp: 200,
          hpRatio: 1.0,
          isLocalPlayer: false,
        });

        // 1. Solo full HP check (Red alone, then Blue alone)
        fixture.rig.syncRobots([redFull], 100, true, 2, false);
        const redSoloMat = getHealthBarMatAndMesh(fixture.scene, 3).mat;
        expect(redSoloMat.emissiveMap).toBeInstanceOf(THREE.DataTexture);
        expect(redSoloMat.map).toBeNull();
        expect(redSoloMat.roughnessMap).toBeNull();
        expect(redSoloMat.metalnessMap).toBeNull();
        const redSoloRow = sampleRowBytes(redSoloMat.emissiveMap as THREE.DataTexture);
        expect(redSoloRow.every((v) => v === 255)).toBe(true);

        // 2. Multiplayer: BOTH Red #3 and Blue #103 online simultaneously at 100% HP
        fixture.rig.syncRobots([redFull, blueFull], 200, true, 2, false);
        const redMat = getHealthBarMatAndMesh(fixture.scene, 3).mat;
        const blueMat = getHealthBarMatAndMesh(fixture.scene, 103).mat;

        // Distinct per-robot WebGPU program cache keys (preserving `|env:<id>`) & distinct DataTextures
        expect(redMat.customProgramCacheKey()).toContain('robot-hp-strip:3');
        expect(blueMat.customProgramCacheKey()).toContain('robot-hp-strip:103');
        expect(redMat.customProgramCacheKey()).toContain(`|env:${envTex.id}`);
        expect(blueMat.customProgramCacheKey()).toContain(`|env:${envTex.id}`);
        expect(redMat.customProgramCacheKey()).not.toBe(blueMat.customProgramCacheKey());
        expect(redMat.emissiveMap).not.toBe(blueMat.emissiveMap);

        // Both Red and Blue have 100% full end-to-end coverage (all 128 texels = 255)
        const redFullRow = sampleRowBytes(redMat.emissiveMap as THREE.DataTexture);
        const blueFullRow = sampleRowBytes(blueMat.emissiveMap as THREE.DataTexture);
        expect(redFullRow.length).toBe(128);
        expect(redFullRow).toEqual(blueFullRow);
        expect(redFullRow[0]).toBe(255);
        expect(redFullRow[63]).toBe(255);
        expect(redFullRow[127]).toBe(255);

        // Overhead 3D HP bar SpriteMaterials are ALSO isolated per robot for WebGPU
        const redOverhead = fixture.scene
          .getObjectByName('Robot_3')!
          .getObjectByName('RobotOverheadHealthBar') as THREE.Sprite;
        const blueOverhead = fixture.scene
          .getObjectByName('Robot_103')!
          .getObjectByName('RobotOverheadHealthBar') as THREE.Sprite;
        const redOverheadMat = redOverhead.material as THREE.SpriteMaterial;
        const blueOverheadMat = blueOverhead.material as THREE.SpriteMaterial;
        expect(redOverheadMat.customProgramCacheKey()).toContain('robot-overhead-hp:3');
        expect(blueOverheadMat.customProgramCacheKey()).toContain('robot-overhead-hp:103');
        expect(redOverheadMat.customProgramCacheKey()).not.toBe(
          blueOverheadMat.customProgramCacheKey(),
        );
        expect(redOverheadMat.map).not.toBe(blueOverheadMat.map);

        // 3. Multiplayer asymmetric damage: Blue drops to 50% while Red stays 100%
        const blueTexBefore = blueMat.emissiveMap as THREE.DataTexture;
        const redTexBefore = redMat.emissiveMap as THREE.DataTexture;
        const blueDataBefore = blueTexBefore.image.data;
        const blueMatVersionBefore = blueMat.version;
        const blueTexVersionBefore = blueTexBefore.version;
        const redTexVersionBefore = redTexBefore.version;
        fixture.rig.syncRobots(
          [redFull, { ...blueFull, hp: 100, hpRatio: 0.5 }],
          300,
          true,
          2,
          false,
        );
        // Blue keeps its single DataTexture identity (zero material.needsUpdate / WebGPU pipeline rebuild)
        // while ping-ponging its backing pixel buffer; Red stays completely untouched & 100% full!
        expect(blueMat.emissiveMap).toBe(blueTexBefore);
        expect(blueMat.version).toBe(blueMatVersionBefore);
        expect(blueTexBefore.version).toBeGreaterThan(blueTexVersionBefore);
        expect(blueTexBefore.image.data).not.toBe(blueDataBefore);
        expect(redMat.emissiveMap).toBe(redTexBefore);
        expect(redTexBefore.version).toBe(redTexVersionBefore);
        const redRowWhileBlue50 = sampleRowBytes(redMat.emissiveMap as THREE.DataTexture);
        const blueRowAt50 = sampleRowBytes(blueMat.emissiveMap as THREE.DataTexture);
        expect(redRowWhileBlue50.every((v) => v === 255)).toBe(true);
        // Unidirectional left-anchored (-Z) shrink from right to left at 50% HP
        if (rearLedInverted) {
          expect(blueRowAt50[127]).toBe(255);
          expect(blueRowAt50[65]).toBe(255);
          expect(blueRowAt50[0]).toBe(0);
        } else {
          expect(blueRowAt50[0]).toBe(255);
          expect(blueRowAt50[62]).toBe(255);
          expect(blueRowAt50[127]).toBe(0);
        }

        // 4. Symmetric check: Red drops to 50% while Blue restores to 100%
        const redDataBefore50 = redTexBefore.image.data;
        const redMatVersionBefore50 = redMat.version;
        fixture.rig.syncRobots(
          [{ ...redFull, hp: 100, hpRatio: 0.5 }, blueFull],
          400,
          true,
          2,
          false,
        );
        const redRowAt50 = sampleRowBytes(redMat.emissiveMap as THREE.DataTexture);
        const blueRowRestored = sampleRowBytes(blueMat.emissiveMap as THREE.DataTexture);
        expect(redRowAt50).toEqual(blueRowAt50);
        expect(blueRowRestored.every((v) => v === 255)).toBe(true);
        expect(redMat.emissiveMap).toBe(redTexBefore);
        expect(redMat.version).toBe(redMatVersionBefore50);
        expect(redTexBefore.image.data).not.toBe(redDataBefore50);

        // 5. Red restores to 100% -> ping-pongs backing buffer cleanly back to full 128/128 coverage
        const redDataAt50 = redTexBefore.image.data;
        fixture.rig.syncRobots([redFull, blueFull], 500, true, 2, false);
        expect(redMat.emissiveMap).toBe(redTexBefore);
        expect(redMat.version).toBe(redMatVersionBefore50);
        expect(redTexBefore.image.data).not.toBe(redDataAt50);
        const redRowRestored = sampleRowBytes(redMat.emissiveMap as THREE.DataTexture);
        expect(redRowRestored.every((v) => v === 255)).toBe(true);
      } finally {
        envTex.dispose();
        fixture.cleanup();
      }
    }
  });

  it('shares default program cache keys across Red and Blue robots/props in WebGL2 while keeping textures independent', async () => {
    const fixture = await createHealthBarRigFixture({
      profileId: 'wheel_leg',
      rearLedInverted: true,
      isWebGpu: false,
      attachDummyMaps: true,
    });
    const disposables: Array<{ dispose(): void }> = [];
    const geo = new THREE.BoxGeometry(0.1, 0.6, 0.1);
    geo.translate(0, 0.74, 0);
    const redPropMat = new THREE.MeshStandardMaterial({ name: 'outpost_hp_red_gl' });
    const bluePropMat = new THREE.MeshStandardMaterial({ name: 'outpost_hp_blue_gl' });
    try {
      const red = makeRobotState({ robotId: 3, team: 'red', hp: 200, maxHp: 200, hpRatio: 1 });
      const blue = makeRobotState({ robotId: 103, team: 'blue', hp: 100, maxHp: 200, hpRatio: 0.5 });
      fixture.rig.syncRobots([red, blue], 100, true, 2, false);

      const redMat = getHealthBarMatAndMesh(fixture.scene, 3).mat;
      const blueMat = getHealthBarMatAndMesh(fixture.scene, 103).mat;
      expect(redMat.customProgramCacheKey()).toBe(blueMat.customProgramCacheKey());
      expect(redMat.emissiveMap).not.toBe(blueMat.emissiveMap);

      const redBar = (fixture.scene.getObjectByName('Robot_3')!.getObjectByName('RobotOverheadHealthBar') as THREE.Sprite).material;
      const blueBar = (fixture.scene.getObjectByName('Robot_103')!.getObjectByName('RobotOverheadHealthBar') as THREE.Sprite).material;
      expect(redBar.customProgramCacheKey()).toBe(blueBar.customProgramCacheKey());
      expect(redBar.map).not.toBe(blueBar.map);

      prepareInteractivePropLightTarget(new THREE.Mesh(geo), redPropMat, 16, 0, 0, 0, disposables, undefined, false);
      prepareInteractivePropLightTarget(new THREE.Mesh(geo), bluePropMat, 16, 1, 0, 0, disposables, undefined, false);
      expect(redPropMat.customProgramCacheKey()).toBe(bluePropMat.customProgramCacheKey());
      expect(redPropMat.emissiveMap).not.toBe(bluePropMat.emissiveMap);
    } finally {
      geo.dispose();
      redPropMat.dispose();
      bluePropMat.dispose();
      for (const d of disposables) d.dispose();
      fixture.cleanup();
    }
  });

  it('synthesizes canonical full-span [0, 1] Z-axis UVs when a robot health_bar mesh has cropped, V-only, or missing UVs', async () => {
    for (const mode of ['cropped', 'v-only', 'missing'] as const) {
      const fixture = await createHealthBarRigFixture({
        profileId: `custom_${mode}`,
        healthBarUvs: mode,
      });
      try {
        fixture.rig.syncRobots(
          [makeRobotState({ robotId: 3, profileId: `custom_${mode}`, hpRatio: 1.0 })],
          100,
          false,
          2,
          false,
        );
        const { mesh } = getHealthBarMatAndMesh(fixture.scene, 3);
        const uv = mesh.geometry.getAttribute('uv');
        expect(uv).toBeDefined();
        let minU = Infinity;
        let maxU = -Infinity;
        for (let i = 0; i < uv.count; i++) {
          minU = Math.min(minU, uv.getX(i));
          maxU = Math.max(maxU, uv.getX(i));
        }
        expect(minU).toBeCloseTo(0, 4);
        expect(maxU).toBeCloseTo(1, 4);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it('isolates Red vs Blue Base/Outpost dynamic emissive cache keys and keeps identical full/50% strip coverage', () => {
    const disposables: Array<{ dispose(): void }> = [];
    const geo = new THREE.BoxGeometry(0.1, 0.6, 0.1);
    geo.translate(0, 0.74, 0);
    const redMesh = new THREE.Mesh(geo);
    const blueMesh = new THREE.Mesh(geo);
    const redMat = new THREE.MeshStandardMaterial({ name: 'outpost_hp_red' });
    const blueMat = new THREE.MeshStandardMaterial({ name: 'outpost_hp_blue' });

    try {
      const redTarget = prepareInteractivePropLightTarget(redMesh, redMat, 16, 0, 0, 0, disposables);
      const blueTarget = prepareInteractivePropLightTarget(blueMesh, blueMat, 16, 1, 0, 0, disposables);

      expect(redMat.customProgramCacheKey()).not.toBe(blueMat.customProgramCacheKey());
      expect(redTarget.hpDataStrip).toBeDefined();
      expect(blueTarget.hpDataStrip).toBeDefined();

      // Coverage lives in the team primary. The other channels fall off
      // towards the coloured rim at different rates for red and blue.
      const coverage = (rgba: Uint8Array, channel: number) => rgba.filter((_, i) => i % 4 === channel);
      const redBufFull = redTarget.hpDataStrip!.buffers[redTarget.hpDataStrip!.activeSlot];
      const blueBufFull = blueTarget.hpDataStrip!.buffers[blueTarget.hpDataStrip!.activeSlot];
      expect(coverage(redBufFull, 0)).toEqual(coverage(blueBufFull, 2));
      expect(coverage(redBufFull, 1)).toEqual(coverage(blueBufFull, 1));
      expect(redBufFull[0]).toBe(255);
      expect(blueBufFull[2]).toBe(255);
      expect(redBufFull[2]).toBeLessThan(16);
      expect(blueBufFull[0]).toBeLessThan(16);

      // Symmetric 50% vertical coverage
      updateHpDataStrip(redTarget.hpDataStrip!, 0.5, false, 0);
      updateHpDataStrip(blueTarget.hpDataStrip!, 0.5, false, 1);
      const redBufHalf = redTarget.hpDataStrip!.buffers[redTarget.hpDataStrip!.activeSlot];
      const blueBufHalf = blueTarget.hpDataStrip!.buffers[blueTarget.hpDataStrip!.activeSlot];
      expect(coverage(redBufHalf, 0)).toEqual(coverage(blueBufHalf, 2));
      expect(coverage(redBufHalf, 1)).toEqual(coverage(blueBufHalf, 1));
      expect(coverage(redBufHalf, 0).filter(value => value > 127)).toHaveLength(redBufHalf.length / 8);
    } finally {
      geo.dispose();
      redMat.dispose();
      blueMat.dispose();
      for (const d of disposables) d.dispose();
    }
  });

  it('preserves exact 1.0 and 0.5 hpRatio for BOTH Red and Blue across multiplayer MatchTick protobuf round-trip & RenderRobotState assembly', () => {
    const hostRef = new RefereeEngine2027('rmuc2027_7v7');
    const guestRef = new RefereeEngine2027('rmuc2027_7v7');

    hostRef.setRobotOnline(3, true);
    hostRef.setRobotOnline(103, true);

    const makePhys = (robotId: number, team: 'red' | 'blue'): PhysicsRobotState => ({
      robotId,
      team,
      profileId: 'wheel_leg',
      position: { x: team === 'red' ? 10 : -10, y: 0, z: 0.2 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      joints: {},
      gimbalWorldYawRad: 0,
      gimbalPitchRad: 0,
      isGrounded: true,
      isFolded: false,
      legHeightM: 0.2,
      chassisPowerWatts: 0,
      superCapEnergyRatio: 1,
      bufferEnergyJ: 60,
      chassisCutSeconds: 0,
    });
    const physList = [makePhys(3, 'red'), makePhys(103, 'blue')];

    // 1. Full HP round-trip: Host -> Protobuf -> Guest -> RenderRobotState
    const fullTick = buildMatchTickFromSnapshot(hostRef.getSnapshot(), 10, Date.now(), {
      referee: hostRef,
    });
    const decodedFull = decodeEnvelope(encodeEnvelope({ matchTick: fullTick })).matchTick!;
    guestRef.hydrateFromMatchTick(decodedFull);

    const hostRenderFull = assembleRenderRobots(physList, hostRef.getSnapshot(), 3, false);
    const guestRenderFull = assembleRenderRobots(physList, guestRef.getSnapshot(), 103, false);

    for (const renderList of [hostRenderFull, guestRenderFull]) {
      const rRed = renderList.find((r) => r.robotId === 3)!;
      const rBlue = renderList.find((r) => r.robotId === 103)!;
      expect(rRed.hp).toBe(200);
      expect(rRed.maxHp).toBe(200);
      expect(rRed.hpRatio).toBe(1);
      expect(rBlue.hp).toBe(200);
      expect(rBlue.maxHp).toBe(200);
      expect(rBlue.hpRatio).toBe(1);
      expect(evaluateHealthStripMask(0.02, rRed.hpRatio, -1, false, true)).toBe(1);
      expect(evaluateHealthStripMask(0.98, rRed.hpRatio, -1, false, true)).toBe(1);
      expect(evaluateHealthStripMask(0.02, rBlue.hpRatio, -1, false, true)).toBe(1);
      expect(evaluateHealthStripMask(0.98, rBlue.hpRatio, -1, false, true)).toBe(1);
    }

    // 2. Symmetric 50% HP round-trip: both Red #3 and Blue #103 take 100 damage -> 100/200
    hostRef.applyRobotDamage(103, 3, 100);
    hostRef.applyRobotDamage(3, 103, 100);
    const halfTick = buildMatchTickFromSnapshot(hostRef.getSnapshot(), 11, Date.now(), {
      referee: hostRef,
    });
    const decodedHalf = decodeEnvelope(encodeEnvelope({ matchTick: halfTick })).matchTick!;
    guestRef.hydrateFromMatchTick(decodedHalf);

    const guestRenderHalf = assembleRenderRobots(physList, guestRef.getSnapshot(), 103, false);
    const rRedHalf = guestRenderHalf.find((r) => r.robotId === 3)!;
    const rBlueHalf = guestRenderHalf.find((r) => r.robotId === 103)!;
    expect(rRedHalf.hpRatio).toBeCloseTo(0.5, 5);
    expect(rBlueHalf.hpRatio).toBeCloseTo(0.5, 5);
    for (const u of [0.05, 0.25, 0.5, 0.75, 0.95]) {
      expect(evaluateHealthStripMask(u, rRedHalf.hpRatio, -1, false, true)).toBeCloseTo(
        evaluateHealthStripMask(u, rBlueHalf.hpRatio, -1, false, true),
        5,
      );
    }
  });

  it('verifies all shipped robot packages declare valid rearLed manifests', () => {
    const robotDirs = fs
      .readdirSync(path.join(ASSETS_ROOT, 'robots'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(ASSETS_ROOT, 'robots', d.name, 'robot.json')))
      .map((d) => d.name);
    expect(robotDirs.length).toBeGreaterThanOrEqual(2);
    for (const dir of robotDirs) {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(ASSETS_ROOT, 'robots', dir, 'robot.json'), 'utf8'),
      ) as { mounts?: { rearLed?: { mountLink?: string } } };
      expect(manifest.mounts?.rearLed?.mountLink).toBeTruthy();
    }
  });
});
