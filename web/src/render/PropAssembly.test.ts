import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  type RenderFrameState,
  type RenderPropState,
} from '@/contracts';
import { extractDevicePropJoints } from './ArenaSceneManager';
import {
  calibrateStructuralPropMaterial,
  createOpticalCrystalSleeveMaterial,
  prepareInteractivePropLightTarget,
  updateArenaPropEmissiveMaterials,
} from './ArenaPropMaterials';
import {
  coreAngleToTickSlot,
  matchesCoreTickSlot,
} from './props/arenaPropAnimator';
import {
  CORE_ALIGN_GREEN,
  CORE_UNLIT_FROSTED,
  DART_GREEN,
  DIFFUSER_DARK,
  UNIFIED_GREEN_LED,
} from './props/arenaPropTextures';
import {
  OUTPOST_MAX_HP_REF,
  PROP_GROUP_CROWN_BLUE,
  PROP_GROUP_CROWN_RED,
  PROP_GROUP_OUTPOST_BLUE_FOOT,
  PROP_GROUP_OUTPOST_BLUE_ROTOR,
  PROP_GROUP_OUTPOST_RED_FOOT,
  PROP_GROUP_OUTPOST_RED_ROTOR,
  PROP_TRANSFORM_COUNT,
  PropAssembly,
  configurePropRoleMaterial,
  createCrystalSleevePhysicalMaterial,
  updatePropEmissiveMaterials,
  type PropLightTarget,
} from './PropAssembly';
import {
  DEFAULT_BLOOM_RADIUS,
  DEFAULT_BLOOM_STRENGTH,
  DEFAULT_BLOOM_THRESHOLD,
  WEBGL_EMITTER_OUTPUT_FRAG,
  WEBGL_PEAK_BLOOM_HIGHPASS_FRAG,
  computePeakBloomExcess,
  normalizeRenderPropState,
} from './ThreeJsRenderBackend';

const REST_PROPS: RenderPropState = {
  redBaseOpening: 0,
  blueBaseOpening: 0,
  redBaseHp: 5000,
  blueBaseHp: 5000,
  redOutpostAngleRad: 0,
  blueOutpostAngleRad: 0,
  redOutpostHp: 1000,
  blueOutpostHp: 1000,
  redOutpostOwner: 'red',
  blueOutpostOwner: 'blue',
  powerRuneAngleRad: 0,
  powerRuneLitMask: 0,
  powerRuneLockedMask: 0,
  powerRuneTeam: 'none',
  stationDoorOpenRed: 0,
  stationDoorOpenBlue: 0,
};

function loadRealPropsXml(): string {
  const xmlPath = path.resolve(
    __dirname,
    '../../../assets/arenas/rmuc2027_7v7/physics/props.xml',
  );
  return fs.readFileSync(xmlPath, 'utf8');
}

describe('PropAssembly MJCF parser & interactive prop shaders', () => {
  it('parses all 45 rigid bodies from real rmuc2027_7v7 props.xml with correct parent hierarchy', () => {
    const assembly = PropAssembly.parseMjcf(loadRealPropsXml());
    expect(assembly.bodies.length).toBe(PROP_TRANSFORM_COUNT - 4);
    expect(assembly.bodies.length).toBe(45);
    expect(assembly.stepSha256).toBe('c41256f923d4f9e4abd72b41892f5a75a8a5c6e9533e7e9a33cade7ea45ad352');

    const byGroup = new Map(assembly.bodies.map((b) => [b.group, b]));

    // Both outposts MUST be top-level (parent === 0), NOT chained under group_1 or group_27!
    const redOutpost = byGroup.get(PROP_GROUP_OUTPOST_RED_FOOT);
    const blueOutpost = byGroup.get(PROP_GROUP_OUTPOST_BLUE_FOOT);
    expect(redOutpost).toBeDefined();
    expect(blueOutpost).toBeDefined();
    expect(redOutpost!.parent).toBe(0);
    expect(blueOutpost!.parent).toBe(0);

    // Outpost rotors are direct children of their respective outpost foot
    expect(byGroup.get(PROP_GROUP_OUTPOST_RED_ROTOR)?.parent).toBe(PROP_GROUP_OUTPOST_RED_FOOT);
    expect(byGroup.get(PROP_GROUP_OUTPOST_BLUE_ROTOR)?.parent).toBe(PROP_GROUP_OUTPOST_BLUE_FOOT);

    // Energy rotor (group 1), station doors (20, 21), base crowns (22, 23) are top-level (parent === 0)
    expect(byGroup.get(1)?.parent).toBe(0);
    expect(byGroup.get(20)?.parent).toBe(0);
    expect(byGroup.get(21)?.parent).toBe(0);
    expect(byGroup.get(PROP_GROUP_CROWN_RED)?.parent).toBe(0);
    expect(byGroup.get(PROP_GROUP_CROWN_BLUE)?.parent).toBe(0);
  });

  it('evaluates grounded Three.js Y-up arena positions for outposts, energy rotor, doors, and crowns', () => {
    const assembly = PropAssembly.parseMjcf(loadRealPropsXml());
    const rest = assembly.evaluateTransforms(REST_PROPS);

    const pos = new THREE.Vector3();

    // Red Outpost (group_27): MJCF (10.900, 3.636, 0.351) -> Three.js (10.900, 0.351, -3.636)
    pos.setFromMatrixPosition(rest[PROP_GROUP_OUTPOST_RED_FOOT]);
    expect(pos.x).toBeCloseTo(10.89997, 3);
    expect(pos.y).toBeCloseTo(0.350588, 5);
    expect(pos.z).toBeCloseTo(-3.635851, 5);

    // Blue Outpost (group_28): MJCF (17.100, 11.364, 0.351) -> Three.js (17.100, 0.351, -11.364)
    pos.setFromMatrixPosition(rest[PROP_GROUP_OUTPOST_BLUE_FOOT]);
    expect(pos.x).toBeCloseTo(17.10002, 3);
    expect(pos.y).toBeCloseTo(0.350588, 5);
    expect(pos.z).toBeCloseTo(-11.364461, 5);

    // Energy rotor (group_1) sits at rest identity around its pivot (NOT offset into sky)
    pos.setFromMatrixPosition(rest[1]);
    expect(pos.length()).toBeLessThan(1e-4);

    // Station doors (groups 20, 21) slide -1.08m vertically when closed (range -1.11812m along ~75deg rail)
    for (const g of [20, 21]) {
      pos.setFromMatrixPosition(rest[g]);
      expect(pos.y).toBeCloseTo(-1.08, 3);
    }

    // Base crowns (groups 22, 23) sit at rest identity offset (0, 0, 0) when crownOffsetMm = 0
    for (const g of [PROP_GROUP_CROWN_RED, PROP_GROUP_CROWN_BLUE]) {
      pos.setFromMatrixPosition(rest[g]);
      expect(pos.length()).toBeLessThan(1e-4);
    }

    // Rotating energy_rotor MUST NOT move group_27 or group_28 (regression check for broken stack.pop)
    const rotated = assembly.evaluateTransforms({
      ...REST_PROPS,
      powerRuneAngleRad: 1.5,
      redOutpostAngleRad: 0.9,
      redBaseCrownOffsetMm: 120,
      stationDoorOpenRed: 1.0,
      stationDoorOpenBlue: 1.0,
    });
    expect(rotated[PROP_GROUP_OUTPOST_RED_FOOT].equals(rest[PROP_GROUP_OUTPOST_RED_FOOT])).toBe(true);
    expect(rotated[PROP_GROUP_OUTPOST_BLUE_FOOT].equals(rest[PROP_GROUP_OUTPOST_BLUE_FOOT])).toBe(true);
    expect(rotated[PROP_GROUP_OUTPOST_RED_ROTOR].equals(rest[PROP_GROUP_OUTPOST_RED_ROTOR])).toBe(false);
    expect(rotated[1].equals(rest[1])).toBe(false);
    // Open station doors return to y = 0 (open rest position in GLB)
    pos.setFromMatrixPosition(rotated[20]);
    expect(pos.y).toBeCloseTo(0, 4);
    pos.setFromMatrixPosition(rotated[21]);
    expect(pos.y).toBeCloseTo(0, 4);
    // Red crown slides -0.12m along Z_three (+Y_mj)
    pos.setFromMatrixPosition(rotated[PROP_GROUP_CROWN_RED]);
    expect(pos.z).toBeCloseTo(-0.12, 4);
  });

  it('drives all interactive lightRoles accurately without painting outpost dart guide red/blue', () => {
    const mkTarget = (
      lightRole: number,
      team: 0 | 1,
      slot = 0,
    ): PropLightTarget => {
      const material = new THREE.MeshStandardMaterial();
      configurePropRoleMaterial(material, lightRole, team);
      return {
        material,
        lightRole,
        team,
        slot,
        joint: 0,
        baseColor: material.color.clone(),
        baseEmissive: new THREE.Color(1, 1, 1),
        baseEmissiveIntensity: 14,
      };
    };

    const runeBladeLit = mkTarget(1, 0, 2);
    const runeBullseyeLit = mkTarget(14, 0, 2);
    const runeBullseyeOff = mkTarget(14, 1, 2);
    const outpostGreenDart = mkTarget(6, 0, 0);
    const outpostArmorRed = mkTarget(4, 0, 0);
    const baseHpCore = mkTarget(3, 0, 0);
    const baseCrystalSleeveMat = createCrystalSleevePhysicalMaterial(
      new THREE.MeshStandardMaterial({ name: 'Crystal sleeve' }),
      0,
    );
    const baseCrystalSleeve: PropLightTarget = {
      material: baseCrystalSleeveMat,
      lightRole: 10,
      team: 0,
      slot: 0,
      joint: 0,
      baseColor: baseCrystalSleeveMat.color.clone(),
      baseEmissive: baseCrystalSleeveMat.emissive.clone(),
      baseEmissiveIntensity: baseCrystalSleeveMat.emissiveIntensity,
    };
    const coreLed = mkTarget(8, 1, 0);

    updatePropEmissiveMaterials(
      [
        runeBladeLit,
        runeBullseyeLit,
        runeBullseyeOff,
        outpostGreenDart,
        outpostArmorRed,
        baseHpCore,
        baseCrystalSleeve,
        coreLed,
      ],
      {
        ...REST_PROPS,
        powerRuneTeam: 'red',
        powerRuneLitMask: 1 << 2,
        powerRuneLockedMask: 0,
        redBaseHp: 2500,
      },
      0.25,
    );

    // Energy rune blade & bullseye for red slot 2 clear the peak-channel bloom threshold (1.85); blue bullseye is off
    expect(runeBladeLit.material.emissiveIntensity).toBeCloseTo(10.5, 2);
    expect(runeBullseyeLit.material.emissiveIntensity).toBeCloseTo(13.0, 2);
    expect(runeBullseyeOff.material.emissiveIntensity).toBe(0);

    // Outpost green dart indicator (lightRole === 6) MUST stay unified #1CE08A emerald green, NOT red or lime!
    expect(outpostGreenDart.material.emissive.r).toBeCloseTo(UNIFIED_GREEN_LED.r, 3);
    expect(outpostGreenDart.material.emissive.g).toBeCloseTo(UNIFIED_GREEN_LED.g, 3);
    expect(outpostGreenDart.material.emissive.b).toBeCloseTo(UNIFIED_GREEN_LED.b, 3);
    expect(DART_GREEN.b).toBeCloseTo(UNIFIED_GREEN_LED.b, 4);
    expect(outpostGreenDart.material.emissiveIntensity).toBeCloseTo(11.0, 2);

    // Outpost dart detector indicators (role 4) are saturated calibrated team red driving studio bloom
    expect(outpostArmorRed.material.emissive.r).toBeGreaterThan(0.9);
    expect(outpostArmorRed.material.emissiveIntensity).toBeCloseTo(13.0, 2);

    // Base HP core (role 3) scales smoothly and crystal sleeve (role 10) is MeshPhysicalMaterial below bloom threshold (1.85)
    expect(baseHpCore.material.emissiveIntensity).toBeGreaterThan(6);
    expect(baseCrystalSleeve.material).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    const physSleeve = baseCrystalSleeve.material as THREE.MeshPhysicalMaterial;
    expect(physSleeve.clearcoat).toBe(1.0);
    expect(physSleeve.ior).toBeCloseTo(1.49, 2);
    expect(physSleeve.roughness).toBeCloseTo(0.12, 2);
    expect(physSleeve.transparent).toBe(true);
    expect(physSleeve.opacity).toBeGreaterThan(0.24);
    expect(physSleeve.opacity).toBeLessThan(0.42);
    expect(physSleeve.emissiveIntensity).toBeLessThan(DEFAULT_BLOOM_THRESHOLD);

    // Core inner pedestal accent LEDs (role 8) stay steady calibrated team blue
    expect(coreLed.material.emissive.b).toBeGreaterThan(0.9);
    expect(coreLed.material.emissiveIntensity).toBeCloseTo(7.5, 2);
  });

  it('keeps energy mechanism and tech core outer ring completely dark and non-flashing when idle or on Main Menu OrbitMenu', () => {
    const mkTarget = (lightRole: number, team: 0 | 1, slot = 0): PropLightTarget => {
      const material = new THREE.MeshStandardMaterial();
      configurePropRoleMaterial(material, lightRole, team);
      return {
        material,
        lightRole,
        team,
        slot,
        joint: 0,
        baseColor: material.color.clone(),
        baseEmissive: new THREE.Color(1, 1, 1),
        baseEmissiveIntensity: 10,
      };
    };

    const redHub = mkTarget(1, 0, 5);
    const redBlade0 = mkTarget(1, 0, 0);
    const redBullseye0 = mkTarget(14, 0, 0);
    const coreRing0 = mkTarget(7, 0, 0);
    const coreRing12 = mkTarget(7, 0, 12);
    const coreBar8 = mkTarget(8, 0, 0);
    const targets = [redHub, redBlade0, redBullseye0, coreRing0, coreRing12, coreBar8];

    // 1. Idle energy state (even if powerRuneTeam is 'red' with zero lit/locked mask) MUST stay 100% dark across time
    for (const t of [0.0, 0.25, 0.5, 1.37]) {
      updatePropEmissiveMaterials(
        targets,
        {
          ...REST_PROPS,
          powerRuneTeam: 'red',
          powerRuneLitMask: 0,
          powerRuneLockedMask: 0,
        },
        t,
      );
      expect(redHub.material.emissiveIntensity).toBe(0);
      expect(redBlade0.material.emissiveIntensity).toBe(0);
      expect(redBullseye0.material.emissiveIntensity).toBe(0);
      // Tech core 36-slot outer ring stays 100% unlit on idle (matching native props.hlsli:162)
      expect(coreRing0.material.emissiveIntensity).toBe(0);
      expect(coreRing12.material.emissiveIntensity).toBe(0);
      // Inner pedestal bar stays steady & calibrated
      expect(coreBar8.material.emissiveIntensity).toBeCloseTo(7.5, 2);
    }

    // 2. Active energy blade MUST stay steady (zero distracting strobe oscillation over time)
    updatePropEmissiveMaterials(
      targets,
      { ...REST_PROPS, powerRuneTeam: 'red', powerRuneLitMask: 0x01, powerRuneLockedMask: 0 },
      0.1,
    );
    const bladeAtT1 = redBlade0.material.emissiveIntensity;
    const bullseyeAtT1 = redBullseye0.material.emissiveIntensity;
    const hubAtT1 = redHub.material.emissiveIntensity;
    expect(bladeAtT1).toBeCloseTo(10.5, 2);
    expect(bullseyeAtT1).toBeCloseTo(13.0, 2);
    expect(hubAtT1).toBeCloseTo(6.5, 2);

    updatePropEmissiveMaterials(
      targets,
      { ...REST_PROPS, powerRuneTeam: 'red', powerRuneLitMask: 0x01, powerRuneLockedMask: 0 },
      0.62,
    );
    expect(redBlade0.material.emissiveIntensity).toBe(bladeAtT1);
    expect(redBullseye0.material.emissiveIntensity).toBe(bullseyeAtT1);

    // 3. Tech core outer ring stays OFF when idle even if joints are moved, and illuminates at stage 1
    updatePropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redCoreStage: 0, redCoreTurnDeg: 25, redCoreJoints: { lift: 50, pitch: 45 } },
      0.1,
    );
    expect(coreRing0.material.emissiveIntensity).toBe(0);
    expect(coreRing12.material.emissiveIntensity).toBe(0);

    updatePropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redCoreStage: 1, redCoreTurnDeg: 25, redCoreJoints: { lift: 50, pitch: 45 } },
      0.1,
    );
    expect(coreRing0.material.emissiveIntensity).toBeGreaterThan(1);
    expect(coreRing0.material.emissive.r).toBeCloseTo(1, 3);
    expect(coreRing0.material.emissive.g).toBeCloseTo(1, 3);
    expect(coreRing0.material.emissive.b).toBeCloseTo(1, 3);

    // 4. Main Menu OrbitMenu normalization clears spurious menu rune bits while leaving live arena untouched
    const menuOrbitFrame: RenderFrameState = {
      menuOrbit: true,
      timestampMs: 1000,
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      cameraMode: 3,
      mainCamera: {
        position: { x: 10, y: 10, z: 8 },
        target: { x: 0.5, y: 0, z: 0.35 },
        up: { x: 0, y: 0, z: 1 },
        fovDeg: 68,
        nearM: 0.08,
        farM: 220,
      },
      robots: [],
      projectiles: [],
      props: {
        ...REST_PROPS,
        powerRuneTeam: 'red',
        powerRuneLitMask: 0x01,
        powerRuneLockedMask: 0,
      },
      quality: DEFAULT_RENDER_QUALITY,
    };
    const normalizedMenu = normalizeRenderPropState(menuOrbitFrame);
    expect(normalizedMenu.powerRuneTeam).toBe('none');
    expect(normalizedMenu.powerRuneLitMask).toBe(0);
    expect(normalizedMenu.powerRuneLockedMask).toBe(0);

    // Live arena Broadcast (fov=62, robots present) preserves active rune state intact
    const arenaFrame: RenderFrameState = {
      ...menuOrbitFrame,
      menuOrbit: false,
      mainCamera: { ...menuOrbitFrame.mainCamera, fovDeg: 62 },
      robots: [
        {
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
          heatRatio: 0, isHeatLocked: false,
          respawnProgress: 0,
          ledState: 0,
          isLocalPlayer: true,
          isAlive: true,
        },
      ],
    };
    const normalizedArena = normalizeRenderPropState(arenaFrame);
    expect(normalizedArena.powerRuneTeam).toBe('red');
    expect(normalizedArena.powerRuneLitMask).toBe(0x01);
  });

  it('extractDevicePropJoints strictly matches /^joint_(\\d+)$/ and preserves quantized submeshes & nested core transforms', () => {
    const root = new THREE.Group();
    root.name = 'mock_device_root';

    // 1. Mimic Meshopt-quantized base.glb `joint_0` (scale=12.225) with multi-primitive child meshes `joint_0_1`, `joint_0_2`
    const joint0 = new THREE.Group();
    joint0.name = 'joint_0';
    joint0.position.set(-0.0008, 0.7612, 0.0002);
    joint0.scale.setScalar(12.225);
    const sub0a = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    sub0a.name = 'joint_0_1';
    const sub0b = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    sub0b.name = 'joint_0_2';
    joint0.add(sub0a, sub0b);
    root.add(joint0);

    // 2. Mimic Meshopt-quantized energy.glb `joint_1` (t=[0, 2.649, 0], scale=0.849) with `joint_1_1`, `joint_1_2`
    const joint1 = new THREE.Group();
    joint1.name = 'joint_1';
    joint1.position.set(0, 2.649, 0);
    joint1.scale.setScalar(0.849);
    const sub1a = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    sub1a.name = 'joint_1_1';
    const sub1b = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    sub1b.name = 'joint_1_2';
    joint1.add(sub1a, sub1b);
    root.add(joint1);

    // 3. Mimic nested core.glb hierarchy `joint_10 -> joint_11` with sibling submesh `joint_10_1`
    const joint10 = new THREE.Group();
    joint10.name = 'joint_10';
    joint10.position.set(0.4, 1.0, -0.6);
    joint10.scale.setScalar(0.5);
    const sub10 = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    sub10.name = 'joint_10_1';
    const joint11 = new THREE.Group();
    joint11.name = 'joint_11';
    joint11.position.set(0.2, 0.4, 0.0);
    joint11.scale.setScalar(0.5);
    const sub11 = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    sub11.name = 'joint_11_1';
    joint11.add(sub11);
    joint10.add(sub10, joint11);
    root.add(joint10);

    const detached = extractDevicePropJoints(root);

    // Strictly 4 wrappers (groups 0, 1, 10, 11) — NEVER rip out joint_0_1..joint_11_1!
    expect(detached.map((d) => d.group).sort((a, b) => a - b)).toEqual([0, 1, 10, 11]);
    const byGroup = new Map(detached.map((d) => [d.group, d]));

    // `joint_0` retains BOTH submeshes AND its quantized scale/translation
    const g0 = byGroup.get(0)!;
    expect(g0.node).toBe(joint0);
    expect(sub0a.parent).toBe(joint0);
    expect(sub0b.parent).toBe(joint0);
    expect(joint0.scale.x).toBeCloseTo(12.225, 5);
    expect(joint0.position.y).toBeCloseTo(0.7612, 4);

    // `joint_1` retains BOTH submeshes AND its quantized Y=2.649m height & scale=0.849
    const g1 = byGroup.get(1)!;
    expect(g1.node).toBe(joint1);
    expect(sub1a.parent).toBe(joint1);
    expect(sub1b.parent).toBe(joint1);
    expect(joint1.position.y).toBeCloseTo(2.649, 4);
    expect(joint1.scale.x).toBeCloseTo(0.849, 5);

    // Nested `joint_10` keeps `joint_10_1` while `joint_11` detaches with exact accumulated world transform
    const g10 = byGroup.get(10)!;
    const g11 = byGroup.get(11)!;
    expect(sub10.parent).toBe(joint10);
    expect(joint11.parent).toBe(g11.wrapper);
    expect(sub11.parent).toBe(joint11);
    expect(g10.node.position.x).toBeCloseTo(0.4, 5);
    expect(g10.node.scale.x).toBeCloseTo(0.5, 5);
    // Accumulated world position of joint_11: (0.4 + 0.5 * 0.2, 1.0 + 0.5 * 0.4, -0.6) = (0.5, 1.2, -0.6)
    expect(g11.node.position.x).toBeCloseTo(0.5, 5);
    expect(g11.node.position.y).toBeCloseTo(1.2, 5);
    expect(g11.node.position.z).toBeCloseTo(-0.6, 5);
    // Accumulated world scale of joint_11: 0.5 * 0.5 = 0.25
    expect(g11.node.scale.x).toBeCloseTo(0.25, 5);
  });

  it('extracts symmetric peak-channel soft-knee studio bloom for Red/Blue/Green LEDs with zero floor/concrete bleed', () => {
    expect(DEFAULT_BLOOM_THRESHOLD).toBeCloseTo(1.85, 3);
    expect(DEFAULT_BLOOM_STRENGTH).toBeCloseTo(0.17, 3);
    expect(DEFAULT_BLOOM_RADIUS).toBeCloseTo(0.36, 3);
    expect(WEBGL_PEAK_BLOOM_HIGHPASS_FRAG).toContain('max(c.r, max(c.g, c.b))');
    expect(WEBGL_PEAK_BLOOM_HIGHPASS_FRAG).toContain('min(energy, 16.0)');
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('smoothstep(1.1, 4.2, peak)');

    // Pure Red Base LED (peak=12.5) and pure Blue Base LED (peak=12.5) extract identical 10.65 excess!
    const redOut = computePeakBloomExcess(12.5, 0.005 * 12.5, 0.002 * 12.5);
    const blueOut = computePeakBloomExcess(0.006 * 12.5, 0.055 * 12.5, 12.5);
    expect(redOut[0]).toBeCloseTo(10.65, 2);
    expect(blueOut[2]).toBeCloseTo(10.65, 2);

    // Extreme HDR spikes clamp cleanly at 16.0 excess
    const clampedOut = computePeakBloomExcess(0, 0, 50.0);
    expect(clampedOut[2]).toBeCloseTo(16.0, 3);

    // Non-emissive white floor paint (~1.02), concrete deck (~0.55), and dark armor (~0.32) produce strictly 0.000 bloom
    expect(computePeakBloomExcess(1.02, 1.02, 1.02)).toEqual([0, 0, 0]);
    expect(computePeakBloomExcess(0.55, 0.55, 0.55)).toEqual([0, 0, 0]);
    expect(computePeakBloomExcess(0.32, 0.32, 0.32)).toEqual([0, 0, 0]);
    // Base crystal sleeve at max HP (1.60) sits softly inside knee (>0, << active LED) without blowout
    const sleeveOut = computePeakBloomExcess(1.6, 0.01, 0.01);
    expect(sleeveOut[0]).toBeLessThan(0.1);
  });

  it('calibrates structural & interactive materials across all 5 arena props (including dart door) without grey washout or flat silhouettes', () => {
    const dummyFlatNormal = new THREE.Texture();
    const metalNormal = new THREE.Texture();
    const disposables: Array<{ dispose(): void }> = [];

    // 1. Primary obsidian powder-coated steel (Base petals, Outpost shaft, Energy gantry, Dart door panel)
    const powderCoat = new THREE.MeshStandardMaterial({
      name: 'Official prop finish',
      color: new THREE.Color(0.009, 0.011, 0.017),
      roughness: 0.72,
      metalness: 0.13,
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    calibrateStructuralPropMaterial(powderCoat);
    expect(powderCoat.normalMap).toBeNull();
    expect(powderCoat.roughness).toBeGreaterThanOrEqual(0.48);
    expect(powderCoat.roughness).toBeLessThanOrEqual(0.58);
    expect(powderCoat.envMapIntensity).toBeCloseTo(0.36, 2);
    expect(powderCoat.color.r).toBeLessThan(0.015);

    // 2. Tech Core 6-DOF anodized black CNC housing
    const coreHousing = new THREE.MeshStandardMaterial({
      name: 'Tech core housing',
      color: new THREE.Color(0.009, 0.011, 0.017),
      roughness: 0.71,
      metalness: 0.14,
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    calibrateStructuralPropMaterial(coreHousing);
    expect(coreHousing.normalMap).toBeNull();
    expect(coreHousing.roughness).toBeCloseTo(0.44, 2);
    expect(coreHousing.metalness).toBeCloseTo(0.34, 2);
    expect(coreHousing.envMapIntensity).toBeCloseTo(0.44, 2);

    // 3. Dart Station door bracket (metal-mr G≈0.539) & architectural Station paint (anti-neon)
    const doorBracket = new THREE.MeshStandardMaterial({
      name: 'Door bracket',
      color: new THREE.Color(0.014, 0.017, 0.023),
      roughness: 0.62,
      metalness: 0.24,
      normalMap: metalNormal,
      normalScale: new THREE.Vector2(0.09, 0.09),
    });
    calibrateStructuralPropMaterial(doorBracket);
    expect(doorBracket.normalMap).toBe(metalNormal);
    expect(doorBracket.roughness).toBeGreaterThanOrEqual(0.8);
    expect(doorBracket.metalness).toBeCloseTo(0.42, 2);
    expect(doorBracket.envMapIntensity).toBeCloseTo(0.46, 2);

    const stationPaintRed = new THREE.MeshStandardMaterial({
      name: 'Station paint',
      color: new THREE.Color(1.0, 0.006, 0.002),
      roughness: 0.69,
      metalness: 0.05,
      normalMap: metalNormal,
      normalScale: new THREE.Vector2(0.09, 0.09),
    });
    calibrateStructuralPropMaterial(stationPaintRed);
    expect(stationPaintRed.color.r).toBeLessThan(0.5);
    expect(stationPaintRed.roughness).toBeGreaterThanOrEqual(0.94);
    expect(stationPaintRed.envMapIntensity).toBeCloseTo(0.20, 2);

    // 4. Dart door sliding rails & neutral alloy hardware (bc=[0.319])
    const doorRail = new THREE.MeshStandardMaterial({
      name: 'Official prop finish',
      color: new THREE.Color(0.319, 0.319, 0.319),
      roughness: 0.79,
      metalness: 0.08,
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    calibrateStructuralPropMaterial(doorRail);
    expect(doorRail.normalMap).toBeNull();
    expect(doorRail.roughness).toBeCloseTo(0.48, 2);
    expect(doorRail.metalness).toBeCloseTo(0.46, 2);
    expect(doorRail.envMapIntensity).toBeCloseTo(0.46, 2);

    // 5. Interactive targets: Crystal sleeve, Tech Core frosted ring (role=7), Rune bullseye (role=14), Dart R (role=11)
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4));
    const sleeveSrc = new THREE.MeshStandardMaterial({
      name: 'Crystal sleeve',
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    const sleeveMat = createOpticalCrystalSleeveMaterial(sleeveSrc, 0);
    const sleeveTarget = prepareInteractivePropLightTarget(mesh, sleeveMat, 10, 0, 0, 0, disposables);
    expect(sleeveMat).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    expect(sleeveMat.clearcoat).toBe(1.0);
    expect(sleeveMat.ior).toBeCloseTo(1.49, 2);
    expect(sleeveMat.envMapIntensity).toBeCloseTo(0.68, 2);
    expect(sleeveMat.emissiveIntensity).toBeLessThan(DEFAULT_BLOOM_THRESHOLD);

    const coreRingMat = new THREE.MeshStandardMaterial({
      name: 'Tech core LED 7',
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    const coreRingTarget = prepareInteractivePropLightTarget(mesh, coreRingMat, 7, 0, 0, 12, disposables);
    expect(coreRingMat.normalMap).toBeNull();
    expect(coreRingMat.roughness).toBeCloseTo(0.62, 2);
    expect(coreRingMat.metalness).toBe(0);

    const runeDiscMat = new THREE.MeshStandardMaterial({
      name: 'Prop LEDs red',
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    const runeDiscTarget = prepareInteractivePropLightTarget(mesh, runeDiscMat, 14, 0, 0, 1, disposables);
    expect(runeDiscMat.normalMap).toBeNull();
    expect(runeDiscMat.roughness).toBeCloseTo(0.24, 2);
    expect(runeDiscMat.envMapIntensity).toBeCloseTo(0.28, 2);

    const dartRMat = new THREE.MeshStandardMaterial({
      name: 'Prop LEDs white R',
      emissive: new THREE.Color(1, 1, 1),
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    const dartRTarget = prepareInteractivePropLightTarget(mesh, dartRMat, 11, 0, 0, 20, disposables);
    expect(dartRTarget.baseEmissiveIntensity).toBeCloseTo(6.8, 2);

    updateArenaPropEmissiveMaterials(
      [sleeveTarget, coreRingTarget, runeDiscTarget, dartRTarget],
      { ...REST_PROPS, redBaseOpening: 1.0 },
      0.1,
      { baseMaxHp: 5000, outpostMaxHp: 1000 },
      null,
    );
    expect(coreRingMat.emissiveIntensity).toBe(0);
    expect(coreRingMat.color.r).toBeGreaterThan(0.13);
    expect(runeDiscMat.emissiveIntensity).toBe(0);
    expect(runeDiscMat.color.r).toBeLessThan(0.01);
    expect(sleeveMat.emissiveIntensity * sleeveMat.opacity).toBeLessThan(DEFAULT_BLOOM_THRESHOLD);
    expect(dartRMat.emissiveIntensity).toBeCloseTo(6.8, 2);

    for (const d of disposables) d.dispose();
    dummyFlatNormal.dispose();
    metalNormal.dispose();
    mesh.geometry.dispose();
  });

  it('keeps the matrix atlas and black substrate fixed through base opening, destruction and outpost takeover', () => {
    const disposables: Array<{ dispose(): void }> = [];
    const atlas = new THREE.Texture();
    const makePanel = (role: number, side: 0 | 1, slot: number) => {
      const mat = new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
      const source = new THREE.PlaneGeometry(0.115, 0.100);
      const mesh = new THREE.Mesh(source, mat);
      disposables.push(source, mat, mat.map!);
      const target = prepareInteractivePropLightTarget(mesh, mat, role, side, slot, 0, disposables, atlas);
      const uv = mesh.geometry.getAttribute('uv');
      expect(uv.getX(0)).toBeCloseTo(role === 22 ? 1 / 3 : 2 / 3);
      expect(uv.getY(3)).toBeCloseTo(0.5);
      expect(uv.getY(0)).toBeCloseTo(1);
      return target;
    };
    const base = makePanel(22, 0, 0), lower = makePanel(22, 0, 3), blue = makePanel(22, 1, 0);
    const rotor = makePanel(23, 0, 2);
    const targets = [base, lower, blue, rotor];
    const versions = targets.map(target => target.material.version);
    const update = (patch: Partial<RenderPropState>) => updateArenaPropEmissiveMaterials(
      targets, { ...REST_PROPS, ...patch }, 1, { baseMaxHp: 5000, outpostMaxHp: 1000 }, null,
    );
    update({ redBaseOpening: 0 });
    expect(base.material.emissive.r).toBe(1);
    expect(blue.material.emissive.b).toBe(1);
    expect(rotor.material.emissive.r).toBe(1);
    update({ redBaseOpening: 1, redBaseHp: 1, redOutpostHp: 0 });
    expect(lower.material.emissive.r).toBe(1);
    expect(rotor.material.emissiveIntensity).toBe(0);
    update({ redBaseHp: 0, redOutpostHp: 500, redOutpostOwner: 'blue' });
    expect(rotor.material.emissive.b).toBe(1);
    expect(base.material.emissiveIntensity).toBe(0);
    expect(lower.material.emissiveIntensity).toBe(0);
    expect(blue.material.emissiveIntensity).toBeGreaterThan(0);
    expect(targets.map(target => target.material.version)).toEqual(versions);
    for (const { material } of targets) {
      expect(material.color.toArray()).toEqual([0.005, 0.006, 0.009]);
      expect(material.map).toBeNull();
      expect(material.emissiveMap).toBe(atlas);
    }
    for (const resource of disposables) resource.dispose();
    atlas.dispose();
  });

  it('contains Base LED & crystal sleeve bloom so lower armor frames stay clean dark charcoal', () => {
    const dummyFlatNormal = new THREE.Texture();
    const disposables: Array<{ dispose(): void }> = [];

    // 1. Base support charcoal (lower armor housing / inner column collar) stays matte dark charcoal
    const baseSupport = new THREE.MeshStandardMaterial({
      name: 'Base support charcoal',
      color: new THREE.Color(0.009, 0.012, 0.017),
      roughness: 0.82,
      metalness: 0.18,
      normalMap: dummyFlatNormal,
      normalScale: new THREE.Vector2(0, 0),
    });
    calibrateStructuralPropMaterial(baseSupport);
    expect(baseSupport.normalMap).toBeNull();
    expect(baseSupport.roughness).toBeGreaterThanOrEqual(0.68);
    expect(baseSupport.metalness).toBeLessThanOrEqual(0.12);
    expect(baseSupport.envMapIntensity).toBeLessThanOrEqual(0.26);

    // 2. Base core (role 3), crystal sleeve (role 10), exterior strip (role 2), dart detector team indicators (role 15), dart crown (role 5)
    const coreMesh = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.30, 0.07));
    coreMesh.position.set(11.611, 0.86, 0);
    const coreMat = new THREE.MeshStandardMaterial({ name: 'Base light core red' });
    const coreTarget = prepareInteractivePropLightTarget(coreMesh, coreMat, 3, 0, 0, 0, disposables);

    const sleeveMat = createOpticalCrystalSleeveMaterial(
      new THREE.MeshStandardMaterial({ name: 'Crystal sleeve' }),
      0,
    );
    const sleeveTarget = prepareInteractivePropLightTarget(coreMesh, sleeveMat, 10, 0, 0, 0, disposables);

    const petalMat = new THREE.MeshStandardMaterial({ name: 'Prop LEDs red' });
    const petalTarget = prepareInteractivePropLightTarget(coreMesh, petalMat, 2, 0, 0, 3, disposables);

    const dartLensMat = new THREE.MeshStandardMaterial({ name: 'Dart detector' });
    const dartLensTarget = prepareInteractivePropLightTarget(coreMesh, dartLensMat, 15, 0, 0, 0, disposables);

    const baseDartMat = new THREE.MeshStandardMaterial({ name: 'Prop LEDs green' });
    const baseDartTarget = prepareInteractivePropLightTarget(coreMesh, baseDartMat, 5, 0, 0, 22, disposables);

    const outpostDartMat = new THREE.MeshStandardMaterial({ name: 'Prop LEDs green' });
    const outpostDartTarget = prepareInteractivePropLightTarget(coreMesh, outpostDartMat, 6, 0, 0, 27, disposables);

    const targets = [
      coreTarget,
      sleeveTarget,
      petalTarget,
      dartLensTarget,
      baseDartTarget,
      outpostDartTarget,
    ];

    // Closed Base: core & crystal sleeve remain strictly unlit (0 emissive) so zero light leaks through closed petals
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseOpening: 0, redBaseHp: 5000 },
      0.1,
      { baseMaxHp: 5000, outpostMaxHp: 1000 },
      null,
    );
    expect(coreMat.emissiveIntensity).toBe(0);
    expect(sleeveMat.emissiveIntensity).toBe(0);

    // Verify the sleeve's alpha-weighted peak and the diffusers' centre and rim separately.
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseOpening: 1.0, redBaseHp: 5000 },
      0.2,
      { baseMaxHp: 5000, outpostMaxHp: 1000 },
      null,
    );
    expect(coreMat.emissiveIntensity).toBeCloseTo(6.8);
    expect(sleeveMat.emissiveIntensity).toBeCloseTo(3.4);
    expect(sleeveMat.emissiveIntensity * sleeveMat.opacity).toBeLessThan(DEFAULT_BLOOM_THRESHOLD);
    expect(petalMat.emissiveIntensity).toBeCloseTo(5.4);
    expect(dartLensMat.emissiveIntensity).toBeCloseTo(3.6);
    const strip = petalTarget.hpDataStrip!;
    const row = strip.buffers[strip.activeSlot];
    expect(row[0]).toBe(255);
    expect(row[1]).toBeLessThan(35);
    expect(row[strip.width * 2 + 1]).toBe(255);
    for (const guide of [baseDartMat, outpostDartMat]) {
      expect(guide.emissiveIntensity).toBeCloseTo(5.6);
      const { data, width } = guide.emissiveMap!.image as { data: Uint8Array; width: number };
      const center = (width * width + width) * 2;
      expect(data[center]).toBeGreaterThan(120);
      expect(data[0]).toBeLessThan(10);
      expect(data[center + 1]).toBe(255);
      expect(data[1]).toBe(255);
    }

    for (const d of disposables) d.dispose();
    dummyFlatNormal.dispose();
    coreMesh.geometry.dispose();
  });

  it('ping-pongs Base core and Crystal sleeve pixels without invalidating render objects during damage', () => {
    const disposables: Array<{ dispose(): void }> = [];
    const coreMesh = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.30, 0.07));
    coreMesh.position.set(11.611, 0.86, 0);

    const coreMat = new THREE.MeshStandardMaterial({ name: 'Base light core red' });
    const coreTarget = prepareInteractivePropLightTarget(coreMesh, coreMat, 3, 0, 0, 0, disposables);

    const sleeveMat = createOpticalCrystalSleeveMaterial(
      new THREE.MeshStandardMaterial({ name: 'Crystal sleeve' }),
      0,
    );
    const sleeveTarget = prepareInteractivePropLightTarget(coreMesh, sleeveMat, 10, 0, 0, 0, disposables);
    const targets = [coreTarget, sleeveTarget];
    const tracker = { baseMaxHp: 5000, outpostMaxHp: OUTPOST_MAX_HP_REF };

    const { texture: core } = coreTarget.hpDataStrip!;
    const { emissiveTexture: glow, alphaTexture: alpha } = sleeveTarget.crystalStrip!;
    const textures = [core, glow, alpha];
    const buffers = textures.map(t => t.image.data);
    const initialVersions = textures.map(t => t.version);
    const materialState = () => targets.map(t => [t.material.version, t.material.customProgramCacheKey()]);
    const initialState = materialState();
    const check = (hp: number, opening: number, increments: number[]) => {
      updateArenaPropEmissiveMaterials(
        targets, { ...REST_PROPS, redBaseHp: hp, redBaseOpening: opening }, 0.1, tracker, null,
      );
      expect(coreMat.emissiveMap).toBe(core);
      expect(sleeveMat.emissiveMap).toBe(glow);
      expect(sleeveMat.alphaMap).toBe(alpha);
      expect(materialState()).toEqual(initialState);
      textures.forEach((texture, i) => {
        expect(texture.version).toBe(initialVersions[i] + increments[i]);
        expect(texture.image.data === buffers[i]).toBe(increments[i] % 2 === 0);
      });
    };
    check(5000, 0, [0, 0, 0]);
    check(2500, 1, [1, 1, 1]);
    check(2499, 1, [1, 1, 1]); // Same HP bucket.
    check(2499, 0.5, [1, 2, 2]); // Only the sleeve tracks opening.
    check(0, 0, [2, 3, 3]);
    check(5000, 1, [3, 4, 4]);

    for (const d of disposables) d.dispose();
    coreMesh.geometry.dispose();
  });

  it('uses official 2027 Outpost max HP (1000) so a full-HP Outpost lights 100% of its 3D vertical HP bar', () => {
    expect(OUTPOST_MAX_HP_REF).toBe(1000);

    // 1. Legacy/contract helper `updatePropEmissiveMaterials` hits 100% intensity at 1000 HP (not 66.7%)
    const legacyBarMat = new THREE.MeshStandardMaterial({ name: 'Outpost bar' });
    configurePropRoleMaterial(legacyBarMat, 16, 0);
    const legacyTarget: PropLightTarget = {
      material: legacyBarMat,
      lightRole: 16,
      team: 0,
      slot: 0,
      joint: 0,
      baseColor: legacyBarMat.color.clone(),
      baseEmissive: new THREE.Color(1, 0, 0),
      baseEmissiveIntensity: 11.5,
    };
    updatePropEmissiveMaterials([legacyTarget], { ...REST_PROPS, redOutpostHp: 1000 }, 0.1);
    expect(legacyBarMat.emissiveIntensity).toBeCloseTo(11.5, 3);

    updatePropEmissiveMaterials([legacyTarget], { ...REST_PROPS, redOutpostHp: 500 }, 0.2);
    expect(legacyBarMat.emissiveIntensity).toBeCloseTo(11.5 * 0.65, 3);
    legacyBarMat.dispose();

    // 2. Active vertical HP DataTexture strip (`role 16`) lights 100% height at 1000 HP and drops top texel at 500 HP
    const disposables: Array<{ dispose(): void }> = [];
    const barMesh = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.58, 0.06));
    barMesh.position.set(3.1, 0.73, -3.86);
    const barMat = new THREE.MeshStandardMaterial({ name: 'Outpost vertical HP bar' });
    const barTarget = prepareInteractivePropLightTarget(barMesh, barMat, 16, 0, 0, 27, disposables);
    expect(barTarget.hpDataStrip).toBeDefined();

    const tracker = { baseMaxHp: 5000, outpostMaxHp: OUTPOST_MAX_HP_REF };
    updateArenaPropEmissiveMaterials([barTarget], { ...REST_PROPS, redOutpostHp: 1000 }, 0.1, tracker, null);
    const strip = barTarget.hpDataStrip!;
    const fullBuf = strip.buffers[strip.activeSlot];
    // Row height-2 (97.7% height, just inside the 1.8% waterline feather) is 100% lit (255),
    // and the feathered top row height-1 (99.2% height) stays bright (~207 vs 0 under old 1500 ref).
    const nearTopRowOffset = (strip.height - 2) * strip.width * 4;
    const topRowOffset = (strip.height - 1) * strip.width * 4;
    expect(fullBuf[0]).toBe(255);
    expect(fullBuf[nearTopRowOffset]).toBe(255);
    expect(fullBuf[topRowOffset]).toBeGreaterThanOrEqual(190);

    updateArenaPropEmissiveMaterials([barTarget], { ...REST_PROPS, redOutpostHp: 500 }, 0.2, tracker, null);
    const halfBuf = strip.buffers[strip.activeSlot];
    expect(halfBuf[0]).toBe(255);
    expect(halfBuf[nearTopRowOffset]).toBe(0);
    expect(halfBuf[topRowOffset]).toBe(0);

    for (const d of disposables) d.dispose();
    barMesh.geometry.dispose();
  });

  it('isolates dynamic emissiveMap LEDs from shared 1x1 GLB dummy maps (WebGPU cache parity) and updates Outpost & Base HP columns cleanly including destroyed->flipped rebuild', () => {
    const disposables: Array<{ dispose(): void }> = [];
    const dummyWhiteTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);

    const mkGlbLedMat = (name: string) =>
      new THREE.MeshStandardMaterial({
        name,
        map: dummyWhiteTex,
        roughnessMap: dummyWhiteTex,
        metalnessMap: dummyWhiteTex,
        emissiveMap: dummyWhiteTex,
      });

    const outpostTopArmorMesh = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.038, 0.14));
    outpostTopArmorMesh.position.set(0.07, 1.407, 0);

    // 2. Prepare interactive targets with shared dummy 1x1 white GLB texture on all slots
    const outpostBarMesh = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.581, 0.04));
    outpostBarMesh.position.set(0, 0.7315, 0.17);
    const baseCoreMesh = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.30, 0.07));
    baseCoreMesh.position.set(11.61, 0.859, 0);
    const basePetalMesh = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.416, 0.08));
    basePetalMesh.position.set(11.42, 0.822, 0.29);

    const staticArmorMat = mkGlbLedMat('Prop LEDs red (role 4)');
    const staticArmorTarget = prepareInteractivePropLightTarget(
      outpostTopArmorMesh,
      staticArmorMat,
      4,
      0,
      0,
      27,
      disposables,
    );
    const outpostBarMat = mkGlbLedMat('Prop LEDs red (role 16)');
    const outpostBarTarget = prepareInteractivePropLightTarget(
      outpostBarMesh,
      outpostBarMat,
      16,
      0,
      0,
      27,
      disposables,
    );
    const basePetalMat = mkGlbLedMat('Prop LEDs red (role 2)');
    const basePetalTarget = prepareInteractivePropLightTarget(
      basePetalMesh,
      basePetalMat,
      2,
      0,
      0,
      3,
      disposables,
    );
    const baseCoreMat = mkGlbLedMat('Base light core red (role 3)');
    const baseCoreTarget = prepareInteractivePropLightTarget(
      baseCoreMesh,
      baseCoreMat,
      3,
      0,
      0,
      0,
      disposables,
    );
    const baseSleeveMat = createOpticalCrystalSleeveMaterial(mkGlbLedMat('Crystal sleeve'), 0);
    const baseSleeveTarget = prepareInteractivePropLightTarget(
      baseCoreMesh,
      baseSleeveMat,
      10,
      0,
      0,
      0,
      disposables,
    );
    const runeBladeMat = mkGlbLedMat('Energy blade (role 1)');
    const runeBladeTarget = prepareInteractivePropLightTarget(
      outpostBarMesh,
      runeBladeMat,
      1,
      0,
      0,
      1,
      disposables,
    );

    // Every interactive LED material clears dummy map/roughnessMap/metalnessMap so WebGPU TextureNode
    // can never deduplicate emissiveMap into map; static LEDs drop dummy emissiveMap; dynamic LEDs
    // get a distinct customProgramCacheKey preventing Nodes.nodeBuilderCache collisions.
    for (const m of [staticArmorMat, outpostBarMat, basePetalMat, baseCoreMat, baseSleeveMat, runeBladeMat]) {
      expect(m.map).toBeNull();
      expect(m.roughnessMap).toBeNull();
      expect(m.metalnessMap).toBeNull();
    }
    expect(staticArmorMat.emissiveMap).toBeNull();
    for (const dynMat of [outpostBarMat, basePetalMat, baseCoreMat, runeBladeMat]) {
      expect(dynMat.emissiveMap).not.toBeNull();
      expect(dynMat.emissiveMap).not.toBe(dummyWhiteTex);
      expect(dynMat.customProgramCacheKey()).not.toBe(staticArmorMat.customProgramCacheKey());
    }

    const rowVal = (strip: NonNullable<typeof outpostBarTarget.hpDataStrip>, row: number) =>
      strip.buffers[strip.activeSlot][(row * strip.width + strip.width / 2) * 4];

    const targets = [
      staticArmorTarget,
      outpostBarTarget,
      basePetalTarget,
      baseCoreTarget,
      baseSleeveTarget,
    ];
    const tracker = { baseMaxHp: 10000, outpostMaxHp: OUTPOST_MAX_HP_REF };

    // 3. Outpost HP 100% -> 50% -> 20% -> 0% -> destroyed & converted to Blue at 50% (500 HP) & 20% (200 HP)
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 10000, redBaseOpening: 1.0, redOutpostHp: 1000, redOutpostOwner: 'red' },
      0.1,
      tracker,
      null,
    );
    expect(rowVal(outpostBarTarget.hpDataStrip!, 0)).toBe(255);
    expect(rowVal(outpostBarTarget.hpDataStrip!, 62)).toBe(255);
    expect(outpostBarMat.emissive.r).toBeGreaterThan(0.9);

    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 5000, redBaseOpening: 1.0, redOutpostHp: 500, redOutpostOwner: 'red' },
      0.2,
      tracker,
      null,
    );
    // Outpost 50% HP: lower half lit (row 20), upper quarter strictly dark (row 48)
    expect(rowVal(outpostBarTarget.hpDataStrip!, 20)).toBe(255);
    expect(rowVal(outpostBarTarget.hpDataStrip!, 48)).toBe(0);
    // Base 50% HP (5000 / 10000): BOTH exterior petal (role 2) and inner core (role 3) match 50% fill
    expect(rowVal(basePetalTarget.hpDataStrip!, 20)).toBe(255);
    expect(rowVal(basePetalTarget.hpDataStrip!, 48)).toBe(0);
    expect(rowVal(baseCoreTarget.hpDataStrip!, 20)).toBe(255);
    expect(rowVal(baseCoreTarget.hpDataStrip!, 48)).toBe(0);

    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 2000, redBaseOpening: 1.0, redOutpostHp: 200, redOutpostOwner: 'red' },
      0.3,
      tracker,
      null,
    );
    // Outpost & Base 20% HP: bottom 15% lit (row 8), above 50% strictly dark (row 32)
    for (const strip of [
      outpostBarTarget.hpDataStrip!,
      basePetalTarget.hpDataStrip!,
      baseCoreTarget.hpDataStrip!,
    ]) {
      expect(rowVal(strip, 8)).toBe(255);
      expect(rowVal(strip, 32)).toBe(0);
      expect(rowVal(strip, 60)).toBe(0);
    }

    // Destroyed Outpost (0 HP): completely off
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 2000, redBaseOpening: 1.0, redOutpostHp: 0, redOutpostOwner: 'red' },
      0.4,
      tracker,
      null,
    );
    expect(outpostBarMat.emissiveIntensity).toBe(0);
    expect(rowVal(outpostBarTarget.hpDataStrip!, 0)).toBe(0);

    // Converted/rebuilt to Blue team at 500 HP (50%): switches to Blue AND fills ONLY 50% (NOT 100%!)
    const verBeforeRebuild = outpostBarMat.version;
    const texVerBeforeRebuild = outpostBarMat.emissiveMap!.version;
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 2000, redBaseOpening: 1.0, redOutpostHp: 500, redOutpostOwner: 'blue' },
      0.5,
      tracker,
      null,
    );
    expect(outpostBarMat.version).toBe(verBeforeRebuild);
    expect(outpostBarMat.emissiveMap!.version).toBe(texVerBeforeRebuild + 1);
    expect(outpostBarMat.emissive.b).toBeGreaterThan(0.9);
    expect(outpostBarMat.emissive.r).toBeLessThan(0.1);
    expect(outpostBarMat.emissiveIntensity).toBeGreaterThan(4.0);
    expect(rowVal(outpostBarTarget.hpDataStrip!, 20)).toBe(255);
    expect(rowVal(outpostBarTarget.hpDataStrip!, 48)).toBe(0);

    // Converted Blue outpost damaged down to 200 HP (20%): stays Blue and drops to 20% height
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 2000, redBaseOpening: 1.0, redOutpostHp: 200, redOutpostOwner: 'blue' },
      0.6,
      tracker,
      null,
    );
    expect(outpostBarMat.emissive.b).toBeGreaterThan(0.9);
    expect(rowVal(outpostBarTarget.hpDataStrip!, 8)).toBe(255);
    expect(rowVal(outpostBarTarget.hpDataStrip!, 32)).toBe(0);

    expect(runeBladeTarget.lightRole).toBe(1);
    for (const d of disposables) d.dispose();
    dummyWhiteTex.dispose();
    outpostTopArmorMesh.geometry.dispose();
    outpostBarMesh.geometry.dispose();
    baseCoreMesh.geometry.dispose();
    basePetalMesh.geometry.dispose();
  });

  it('drives all 9 official 2027 Tech Core LED stages (0..8) across role 7, role 8, and role 9 on both updateArenaPropEmissiveMaterials and updatePropEmissiveMaterials', () => {
    // 1. Tick-slot mapping & 0-degree apex split (tick 18 -> slots 17 & 19)
    expect(coreAngleToTickSlot(-90)).toBe(0);
    expect(coreAngleToTickSlot(-5)).toBe(17);
    expect(coreAngleToTickSlot(0)).toBe(18);
    expect(coreAngleToTickSlot(5)).toBe(19);
    expect(coreAngleToTickSlot(45)).toBe(27);
    expect(coreAngleToTickSlot(60)).toBe(30);
    expect(coreAngleToTickSlot(90)).toBe(36);
    expect(coreAngleToTickSlot(-135)).toBe(0);
    expect(coreAngleToTickSlot(135)).toBe(36);

    expect(matchesCoreTickSlot(17, 18)).toBe(true);
    expect(matchesCoreTickSlot(19, 18)).toBe(true);
    expect(matchesCoreTickSlot(16, 18)).toBe(false);
    expect(matchesCoreTickSlot(20, 18)).toBe(false);
    expect(matchesCoreTickSlot(27, 27)).toBe(true);
    expect(matchesCoreTickSlot(26, 27)).toBe(false);

    const expectWhite = (mat: THREE.MeshStandardMaterial) => {
      expect(mat.emissive.r).toBeCloseTo(1, 3);
      expect(mat.emissive.g).toBeCloseTo(1, 3);
      expect(mat.emissive.b).toBeCloseTo(1, 3);
    };
    const expectRed = (mat: THREE.MeshStandardMaterial) => {
      expect(mat.emissive.r).toBeGreaterThan(0.95);
      expect(mat.emissive.g).toBeLessThan(0.05);
      expect(mat.emissive.b).toBeLessThan(0.05);
    };
    const expectBlue = (mat: THREE.MeshStandardMaterial) => {
      expect(mat.emissive.b).toBeGreaterThan(0.95);
      expect(mat.emissive.r).toBeLessThan(0.05);
      expect(mat.emissive.g).toBeLessThan(0.1);
    };
    const expectGreen = (mat: THREE.MeshStandardMaterial) => {
      expect(mat.emissive.r).toBeCloseTo(CORE_ALIGN_GREEN.r, 3);
      expect(mat.emissive.g).toBeCloseTo(CORE_ALIGN_GREEN.g, 3);
      expect(mat.emissive.b).toBeCloseTo(CORE_ALIGN_GREEN.b, 3);
    };
    const expectOff = (mat: THREE.MeshStandardMaterial) => {
      expect(mat.emissiveIntensity).toBe(0);
      expect(mat.emissive.r).toBe(0);
      expect(mat.emissive.g).toBe(0);
      expect(mat.emissive.b).toBe(0);
    };

    const runSuite = (pipeline: 'animator' | 'assembly') => {
      const disposables: Array<{ dispose(): void }> = [];
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
      const tracker = { baseMaxHp: 10000, outpostMaxHp: OUTPOST_MAX_HP_REF };
      const idleBarI = pipeline === 'animator' ? 5.8 : 7.5;
      const activeI = pipeline === 'animator' ? 7.2 : 10.0;
      const whiteI = pipeline === 'animator' ? 6.8 : 9.5;

      const mkCoreTarget = (role: 7 | 8 | 9, team: 0 | 1, slot = 0) => {
        const mat = new THREE.MeshStandardMaterial({ name: `core_${role}_${team}_${slot}` });
        if (pipeline === 'animator') {
          return prepareInteractivePropLightTarget(mesh, mat, role, team, slot, 0, disposables);
        }
        configurePropRoleMaterial(mat, role, team);
        const target: PropLightTarget = {
          material: mat,
          lightRole: role,
          team,
          slot,
          joint: 0,
          baseColor: mat.color.clone(),
          baseEmissive: new THREE.Color(0, 0, 0),
          baseEmissiveIntensity: 0,
        };
        return target;
      };

      const redSlots = {
        s0: mkCoreTarget(7, 0, 0),
        s12: mkCoreTarget(7, 0, 12),
        s17: mkCoreTarget(7, 0, 17),
        s19: mkCoreTarget(7, 0, 19),
        s27: mkCoreTarget(7, 0, 27),
        s36: mkCoreTarget(7, 0, 36),
      };
      const redSide = mkCoreTarget(8, 0, 0);
      const redMark = mkCoreTarget(9, 0, 0);

      const blueSlots = {
        s17: mkCoreTarget(7, 1, 17),
        s19: mkCoreTarget(7, 1, 19),
        s27: mkCoreTarget(7, 1, 27),
        s30: mkCoreTarget(7, 1, 30),
      };
      const blueSide = mkCoreTarget(8, 1, 0);
      const blueMark = mkCoreTarget(9, 1, 0);

      const allTargets = [
        ...Object.values(redSlots),
        redSide,
        redMark,
        ...Object.values(blueSlots),
        blueSide,
        blueMark,
      ];

      const initialVersions = allTargets.map((t) => t.material.version);

      const apply = (props: RenderPropState, timeSec: number) => {
        if (pipeline === 'animator') {
          updateArenaPropEmissiveMaterials(
            allTargets as Parameters<typeof updateArenaPropEmissiveMaterials>[0],
            props,
            timeSec,
            tracker,
            null,
          );
        } else {
          updatePropEmissiveMaterials(allTargets, props, timeSec);
        }
      };

      // Stage 0 (Idle): role 7 stays OFF even with manually moved pose/joints; role 8 & 9 stay SOLID Team
      for (const t of [0.1, 0.7]) {
        apply(
          {
            ...REST_PROPS,
            redCoreStage: 0,
            redCoreTurnDeg: 40,
            redCoreJoints: { shoulder: 25, elbow: -30, lift: 90, pitch: 60, roll: 45 },
          },
          t,
        );
        for (const s of Object.values(redSlots)) {
          expectOff(s.material);
          if (pipeline === 'animator') {
            expect(s.material.color.r).toBeCloseTo(CORE_UNLIT_FROSTED.r, 3);
          }
        }
        expectRed(redSide.material);
        expect(redSide.material.emissiveIntensity).toBeCloseTo(idleBarI, 2);
        expectRed(redMark.material);
        expect(redMark.material.emissiveIntensity).toBeCloseTo(idleBarI, 2);
      }

      // Stage 1 (Arm moving): role 7 pure WHITE chase wave at 0.6 rev/s; role 8 & 9 SOLID Team
      apply({ ...REST_PROPS, redCoreStage: 1 }, 0.0);
      expectWhite(redSlots.s0.material);
      expect(redSlots.s0.material.emissiveIntensity).toBeCloseTo(whiteI, 2);
      if (pipeline === 'animator') {
        expect(redSlots.s0.material.color.r).toBeCloseTo(CORE_UNLIT_FROSTED.r, 3);
      }
      expectOff(redSlots.s19.material);
      expectRed(redSide.material);
      expect(redSide.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectRed(redMark.material);
      expect(redMark.material.emissiveIntensity).toBeCloseTo(activeI, 2);

      // Half-revolution later (timeSec * 0.6 = 0.5): slot 19 (pos = 18) hits wave peak, slot 0 is OFF
      apply({ ...REST_PROPS, redCoreStage: 1 }, 0.5 / 0.6);
      expectWhite(redSlots.s19.material);
      expect(redSlots.s19.material.emissiveIntensity).toBeCloseTo(whiteI, 2);
      expectOff(redSlots.s0.material);
      expectRed(redSide.material);
      expect(redSide.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectRed(redMark.material);
      expect(redMark.material.emissiveIntensity).toBeCloseTo(activeI, 2);

      // Stage 2: 1 Hz WHITE blink on role 7; 1 Hz Team blink on BOTH role 8 & role 9
      apply({ ...REST_PROPS, redCoreStage: 2 }, 0.2);
      expectWhite(redSlots.s0.material);
      expect(redSlots.s0.material.emissiveIntensity).toBeCloseTo(whiteI, 2);
      expectRed(redSide.material);
      expect(redSide.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectRed(redMark.material);
      expect(redMark.material.emissiveIntensity).toBeCloseTo(activeI, 2);

      apply({ ...REST_PROPS, redCoreStage: 2 }, 0.7);
      expectOff(redSlots.s0.material);
      expectOff(redSide.material);
      expectOff(redMark.material);
      if (pipeline === 'animator') {
        expect(redSide.material.color.r).toBeCloseTo(DIFFUSER_DARK.r, 4);
      }

      // Stage 3: role 7 = 1 Hz WHITE, role 8 = 1 Hz Team, role 9 = 3 Hz Team!
      // t = 0.10 -> 1Hz ON, 3Hz ON
      apply({ ...REST_PROPS, redCoreStage: 3 }, 0.1);
      expectWhite(redSlots.s12.material);
      expectRed(redSide.material);
      expectRed(redMark.material);
      // t = 0.25 -> 1Hz ON, 3Hz OFF (fract(0.75) = 0.75 >= 0.5)
      apply({ ...REST_PROPS, redCoreStage: 3 }, 0.25);
      expectWhite(redSlots.s12.material);
      expectRed(redSide.material);
      expectOff(redMark.material);
      // t = 0.40 -> 1Hz ON, 3Hz ON (fract(1.20) = 0.20 < 0.5)
      apply({ ...REST_PROPS, redCoreStage: 3 }, 0.4);
      expectWhite(redSlots.s12.material);
      expectRed(redSide.material);
      expectRed(redMark.material);
      // t = 0.75 -> 1Hz OFF, 3Hz ON (fract(2.25) = 0.25 < 0.5)
      apply({ ...REST_PROPS, redCoreStage: 3 }, 0.75);
      expectOff(redSlots.s12.material);
      expectOff(redSide.material);
      expectRed(redMark.material);
      // t = 0.90 -> 1Hz OFF, 3Hz OFF
      apply({ ...REST_PROPS, redCoreStage: 3 }, 0.9);
      expectOff(redSlots.s12.material);
      expectOff(redSide.material);
      expectOff(redMark.material);

      // Stage 4: role 7 = 1 Hz WHITE; BOTH role 8 & role 9 = 3 Hz Team
      apply({ ...REST_PROPS, redCoreStage: 4 }, 0.25);
      expectWhite(redSlots.s12.material);
      expectOff(redSide.material);
      expectOff(redMark.material);

      apply({ ...REST_PROPS, redCoreStage: 4 }, 0.75);
      expectOff(redSlots.s12.material);
      expectRed(redSide.material);
      expectRed(redMark.material);

      // Stage 5: role 7 = 1 Hz WHITE; BOTH role 8 & role 9 = SOLID Team
      apply({ ...REST_PROPS, redCoreStage: 5 }, 0.2);
      expectWhite(redSlots.s12.material);
      expectRed(redSide.material);
      expectRed(redMark.material);

      apply({ ...REST_PROPS, redCoreStage: 5 }, 0.7);
      expectOff(redSlots.s12.material);
      expectRed(redSide.material);
      expect(redSide.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectRed(redMark.material);
      expect(redMark.material.emissiveIntensity).toBeCloseTo(activeI, 2);

      // Stage 6 (Step 5 aligning): target slot = SOLID Team, current slot = SOLID WHITE, others OFF
      // Case A: target = 45° (slot 27), current roll = 0° (tick 18 -> apex split slots 17 & 19)
      apply(
        {
          ...REST_PROPS,
          redCoreStage: 6,
          redCoreTargetDeg: 45,
          redCoreJoints: { roll: 0 },
        },
        0.75,
      );
      expectRed(redSlots.s27.material);
      expect(redSlots.s27.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectWhite(redSlots.s17.material);
      expect(redSlots.s17.material.emissiveIntensity).toBeCloseTo(whiteI, 2);
      expectWhite(redSlots.s19.material);
      expect(redSlots.s19.material.emissiveIntensity).toBeCloseTo(whiteI, 2);
      expectOff(redSlots.s0.material);
      expectOff(redSlots.s12.material);
      expectOff(redSlots.s36.material);
      expectRed(redSide.material);
      expectRed(redMark.material);

      // Case B: target = 0° (apex split slots 17 & 19), current roll = 45° (slot 27)
      apply(
        {
          ...REST_PROPS,
          redCoreStage: 6,
          redCoreTargetDeg: 0,
          redCoreJoints: { roll: 45 },
        },
        0.75,
      );
      expectRed(redSlots.s17.material);
      expectRed(redSlots.s19.material);
      expectWhite(redSlots.s27.material);
      expectOff(redSlots.s0.material);
      expectOff(redSlots.s12.material);

      // Stage 7 (Step 5 aligned): target slot = SOLID GREEN, others OFF; role 8 & 9 SOLID Team
      apply(
        {
          ...REST_PROPS,
          redCoreStage: 7,
          redCoreTargetDeg: 45,
          redCoreJoints: { roll: 45 },
        },
        0.75,
      );
      expectGreen(redSlots.s27.material);
      expect(redSlots.s27.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectOff(redSlots.s0.material);
      expectOff(redSlots.s17.material);
      expectOff(redSlots.s19.material);
      expectOff(redSlots.s36.material);
      expectRed(redSide.material);
      expectRed(redMark.material);

      // Stage 7 at 0° apex lights BOTH slots 17 & 19 green
      apply(
        {
          ...REST_PROPS,
          redCoreStage: 7,
          redCoreTargetDeg: 0,
          redCoreJoints: { roll: 0 },
        },
        0.75,
      );
      expectGreen(redSlots.s17.material);
      expectGreen(redSlots.s19.material);
      expectOff(redSlots.s27.material);

      // Stage 8 (Confirmed / Recycling): 3 Hz WHITE on role 7; 3 Hz Team on role 8 & 9
      apply({ ...REST_PROPS, redCoreStage: 8 }, 0.1);
      expectWhite(redSlots.s0.material);
      expect(redSlots.s0.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectRed(redSide.material);
      expect(redSide.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectRed(redMark.material);
      expect(redMark.material.emissiveIntensity).toBeCloseTo(activeI, 2);

      apply({ ...REST_PROPS, redCoreStage: 8 }, 0.25);
      expectOff(redSlots.s0.material);
      expectOff(redSide.material);
      expectOff(redMark.material);

      // Lv.4 Red/Blue independence: Red stage 6 (target 45, roll 0) vs Blue stage 7 (target 60, roll 60)
      apply(
        {
          ...REST_PROPS,
          redCoreStage: 6,
          redCoreTargetDeg: 45,
          redCoreJoints: { roll: 0 },
          blueCoreStage: 7,
          blueCoreTargetDeg: 60,
          blueCoreJoints: { roll: 60 },
        },
        0.25,
      );
      expectRed(redSlots.s27.material);
      expectWhite(redSlots.s17.material);
      expectWhite(redSlots.s19.material);
      expectRed(redSide.material);
      expectRed(redMark.material);

      expectGreen(blueSlots.s30.material);
      expectOff(blueSlots.s27.material);
      expectOff(blueSlots.s17.material);
      expectOff(blueSlots.s19.material);
      expectBlue(blueSide.material);
      expect(blueSide.material.emissiveIntensity).toBeCloseTo(activeI, 2);
      expectBlue(blueMark.material);
      expect(blueMark.material.emissiveIntensity).toBeCloseTo(activeI, 2);

      // Zero material.needsUpdate churn across ALL stages & timestamps
      allTargets.forEach((t, idx) => {
        expect(t.material.version).toBe(initialVersions[idx]);
      });

      for (const d of disposables) d.dispose();
      for (const t of allTargets) t.material.dispose();
      mesh.geometry.dispose();
    };

    runSuite('animator');
    runSuite('assembly');
  });

  it('keeps independent stable WebGPU programs and half-lit LEDs when a 500 HP outpost changes owner', () => {
    const disposables: Array<{ dispose(): void }> = [];
    const buildBarMesh = () => {
      const geo = new THREE.PlaneGeometry(0.1, 0.581);
      geo.translate(0, 0.441 + 0.581 * 0.5, 0);
      return new THREE.Mesh(geo);
    };

    const redMesh = buildBarMesh();
    const blueMesh = buildBarMesh();
    const redMat = new THREE.MeshStandardMaterial({ name: 'outpost_red_bar' });
    const blueMat = new THREE.MeshStandardMaterial({ name: 'outpost_blue_bar' });
    const redTarget = prepareInteractivePropLightTarget(redMesh, redMat, 16, 0, 0, 0, disposables);
    const blueTarget = prepareInteractivePropLightTarget(blueMesh, blueMat, 16, 1, 0, 0, disposables);

    // Distinct WebGPU cache keys per outpost prevent cross-outpost NodeBuilderState poisoning
    expect(redMat.customProgramCacheKey()).not.toBe(blueMat.customProgramCacheKey());
    expect(redMat.customProgramCacheKey()).toContain(`prop-emissive-map:t0:r16:s0:${redMat.emissiveMap!.id}`);
    expect(blueMat.customProgramCacheKey()).toContain(`prop-emissive-map:t1:r16:s0:${blueMat.emissiveMap!.id}`);

    // Even if tracker starts with a smaller value (e.g. 500), official 1000 HP denominator is enforced!
    const tracker = { baseMaxHp: 10000, outpostMaxHp: 500 };

    // 1. Both outposts intact at 1000 HP
    updateArenaPropEmissiveMaterials(
      [redTarget, blueTarget],
      { ...REST_PROPS, redOutpostHp: 1000, blueOutpostHp: 1000, redOutpostOwner: 'red', blueOutpostOwner: 'blue' },
      0.1,
      tracker,
      null,
    );
    const blueKeyAt1000 = blueMat.customProgramCacheKey();
    const blueTexAt1000 = blueMat.emissiveMap!;

    // 2. Blue outpost destroyed (0 HP) -> rebuilt as Red's outpost at 500 HP
    updateArenaPropEmissiveMaterials(
      [redTarget, blueTarget],
      { ...REST_PROPS, redOutpostHp: 1000, blueOutpostHp: 0, redOutpostOwner: 'red', blueOutpostOwner: 'blue' },
      0.2,
      tracker,
      null,
    );
    expect(blueMat.emissiveIntensity).toBe(0);

    updateArenaPropEmissiveMaterials(
      [redTarget, blueTarget],
      { ...REST_PROPS, redOutpostHp: 1000, blueOutpostHp: 500, redOutpostOwner: 'red', blueOutpostOwner: 'red' },
      0.3,
      tracker,
      null,
    );

    // Color flipped to Red primary
    expect(blueMat.emissive.r).toBeGreaterThan(0.9);
    expect(blueMat.emissive.b).toBeLessThan(0.1);
    expect(blueMat.emissiveIntensity).toBeGreaterThan(0);

    // Active 4x64 vertical DataTexture is EXACTLY half-lit (bottom 50% lit, top 50% dark — NOT full!)
    const strip = blueTarget.hpDataStrip!;
    const data = strip.buffers[strip.activeSlot];
    const sampleRow = (y: number) => data[(y * strip.width + 0) * 4];
    expect(sampleRow(8)).toBe(255); // bottom quarter lit
    expect(sampleRow(24)).toBe(255); // below 50% waterline lit
    expect(sampleRow(48)).toBe(0); // upper half dark
    expect(sampleRow(60)).toBe(0); // top dark

    // Flipping owner at the same HP still publishes the other pixel buffer under the same binding.
    const texBeforeFlip = blueMat.emissiveMap!;
    const keyBeforeFlip = blueMat.customProgramCacheKey();
    expect(keyBeforeFlip).toContain(`prop-emissive-map:t1:r16:s0:${texBeforeFlip.id}`);
    expect(texBeforeFlip).toBe(blueTexAt1000);
    expect(keyBeforeFlip).toBe(blueKeyAt1000);
    const verBeforeFlip = texBeforeFlip.version;
    const slotBeforeFlip = strip.activeSlot;
    expect(blueKeyAt1000).toContain(`prop-emissive-map:t1:r16:s0:${blueTexAt1000.id}`);

    updateArenaPropEmissiveMaterials(
      [redTarget, blueTarget],
      { ...REST_PROPS, redOutpostHp: 1000, blueOutpostHp: 500, redOutpostOwner: 'red', blueOutpostOwner: 'blue' },
      0.4,
      tracker,
      null,
    );
    expect(blueMat.emissiveMap).toBe(texBeforeFlip);
    expect(blueMat.customProgramCacheKey()).toBe(keyBeforeFlip);
    expect(blueMat.emissive.b).toBeGreaterThan(0.9);
    expect(blueMat.emissive.r).toBeLessThan(0.1);
    expect(texBeforeFlip.version).toBe(verBeforeFlip + 1);
    expect(strip.activeSlot).not.toBe(slotBeforeFlip);
    expect(strip.texture.image.data).toBe(strip.buffers[strip.activeSlot]);

    for (const d of disposables) d.dispose();
    redMat.dispose();
    blueMat.dispose();
    redMesh.geometry.dispose();
    blueMesh.geometry.dispose();
  });
});
