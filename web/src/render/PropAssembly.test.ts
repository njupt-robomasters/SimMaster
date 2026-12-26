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
    expect(assembly.stepSha256).toMatch(/^[0-9a-f]{64}$/);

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

    // Red Outpost (group_27): MJCF (3.100, 3.864, 0.350) -> Three.js (3.100, 0.350, -3.864)
    pos.setFromMatrixPosition(rest[PROP_GROUP_OUTPOST_RED_FOOT]);
    expect(pos.x).toBeCloseTo(3.10003, 3);
    expect(pos.y).toBeCloseTo(0.35027, 3);
    expect(pos.z).toBeCloseTo(-3.86414, 3);

    // Blue Outpost (group_28): MJCF (-3.100, -3.864, 0.350) -> Three.js (-3.100, 0.350, +3.864)
    pos.setFromMatrixPosition(rest[PROP_GROUP_OUTPOST_BLUE_FOOT]);
    expect(pos.x).toBeCloseTo(-3.10002, 3);
    expect(pos.y).toBeCloseTo(0.35027, 3);
    expect(pos.z).toBeCloseTo(3.86445, 3);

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
    // Red crown slides +0.12m along +Z_three (-Y_mj)
    pos.setFromMatrixPosition(rotated[PROP_GROUP_CROWN_RED]);
    expect(pos.z).toBeCloseTo(0.12, 4);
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

    // Outpost green dart indicator (lightRole === 6) MUST stay crisp emerald green, NOT red!
    expect(outpostGreenDart.material.emissive.g).toBeGreaterThan(0.9);
    expect(outpostGreenDart.material.emissive.r).toBeLessThan(0.1);
    expect(outpostGreenDart.material.emissiveIntensity).toBeCloseTo(11.0, 2);

    // Outpost armor LEDs (role 4) are saturated calibrated team red driving studio bloom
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

    // 3. Tech core outer ring illuminates cleanly once arm is actively deployed
    updatePropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redCoreTurnDeg: 25, redCoreJoints: { lift: 50, pitch: 45 } },
      0.1,
    );
    expect(coreRing0.material.emissiveIntensity).toBeGreaterThan(1);

    // 4. Main Menu OrbitMenu normalization clears spurious menu rune bits while leaving live arena untouched
    const menuOrbitFrame: RenderFrameState = {
      timestampMs: 1000,
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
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
      mainCamera: { ...menuOrbitFrame.mainCamera, fovDeg: 62 },
      robots: [
        {
          robotId: 3,
          team: 'red',
          profileId: 'wheel_leg',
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
    expect(sleeveMat.emissiveIntensity).toBeLessThan(DEFAULT_BLOOM_THRESHOLD);
    expect(dartRMat.emissiveIntensity).toBeCloseTo(6.8, 2);

    for (const d of disposables) d.dispose();
    dummyFlatNormal.dispose();
    metalNormal.dispose();
    mesh.geometry.dispose();
  });

  it('contains Base LED & crystal sleeve bloom so lower armor plates and stickers stay clean dark charcoal', () => {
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

    // 2. Base core (role 3), crystal sleeve (role 10), exterior strip (role 2), armor lenses (role 15), dart crown (role 5)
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

    const armorLensMat = new THREE.MeshStandardMaterial({ name: 'Armor lenses' });
    const armorLensTarget = prepareInteractivePropLightTarget(coreMesh, armorLensMat, 15, 0, 0, 0, disposables);

    const baseDartMat = new THREE.MeshStandardMaterial({ name: 'Prop LEDs green' });
    const baseDartTarget = prepareInteractivePropLightTarget(coreMesh, baseDartMat, 5, 0, 0, 22, disposables);

    const outpostDartMat = new THREE.MeshStandardMaterial({ name: 'Prop LEDs green' });
    const outpostDartTarget = prepareInteractivePropLightTarget(coreMesh, outpostDartMat, 6, 0, 0, 27, disposables);

    const targets = [
      coreTarget,
      sleeveTarget,
      petalTarget,
      armorLensTarget,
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

    // Open Base: LEDs stay bright & crisp yet tightly restrained to eliminate lower armor bleed
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseOpening: 1.0, redBaseHp: 5000 },
      0.2,
      { baseMaxHp: 5000, outpostMaxHp: 1000 },
      null,
    );
    expect(coreMat.emissiveIntensity).toBeGreaterThanOrEqual(3.2);
    expect(coreMat.emissiveIntensity).toBeLessThanOrEqual(4.5);
    expect(sleeveMat.emissiveIntensity).toBeGreaterThan(0.4);
    expect(sleeveMat.emissiveIntensity).toBeLessThanOrEqual(0.85);
    expect(sleeveMat.opacity).toBeLessThanOrEqual(0.34);
    expect(petalMat.emissiveIntensity).toBeGreaterThanOrEqual(3.2);
    expect(petalMat.emissiveIntensity).toBeLessThanOrEqual(4.5);
    expect(armorLensMat.emissiveIntensity).toBeGreaterThanOrEqual(2.8);
    expect(armorLensMat.emissiveIntensity).toBeLessThanOrEqual(3.6);
    // Outpost green dart indicator (role 6) stays untouched at 6.4 while Base dart crown (role 5) is tightened
    expect(baseDartMat.emissiveIntensity).toBeCloseTo(4.2, 2);
    expect(outpostDartMat.emissiveIntensity).toBeCloseTo(6.4, 2);

    for (const d of disposables) d.dispose();
    dummyFlatNormal.dispose();
    coreMesh.geometry.dispose();
  });

  it('refreshes WebGPU bind groups (material.needsUpdate) on Base core (role 3) and Crystal sleeve (role 10) texture swaps without steady-state churn', () => {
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

    const initCoreMap = coreMat.emissiveMap;
    const initSleeveEmissive = sleeveMat.emissiveMap;
    const initSleeveAlpha = sleeveMat.alphaMap;
    expect(initCoreMap).not.toBeNull();
    expect(initSleeveEmissive).not.toBeNull();
    expect(initSleeveAlpha).not.toBeNull();

    // Steady-state frame matching initial baked bucket (HP=5000, opening=0): zero needsUpdate churn
    const coreVer0 = coreMat.version;
    const sleeveVer0 = sleeveMat.version;
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 5000, redBaseOpening: 0 },
      0.1,
      tracker,
      null,
    );
    expect(coreMat.version).toBe(coreVer0);
    expect(sleeveMat.version).toBe(sleeveVer0);

    // Base HP & opening change -> ping-pong DataTextures swap AND material.version increments on BOTH role 3 & role 10
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 2500, redBaseOpening: 1.0 },
      0.2,
      tracker,
      null,
    );
    expect(coreMat.emissiveMap).not.toBe(initCoreMap);
    expect(coreMat.version).toBeGreaterThan(coreVer0);
    expect(sleeveMat.emissiveMap).not.toBe(initSleeveEmissive);
    expect(sleeveMat.alphaMap).not.toBe(initSleeveAlpha);
    expect(sleeveMat.version).toBeGreaterThan(sleeveVer0);

    // Repeating same HP & opening bucket causes zero additional material.needsUpdate churn
    const coreVer1 = coreMat.version;
    const sleeveVer1 = sleeveMat.version;
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 2500, redBaseOpening: 1.0 },
      0.3,
      tracker,
      null,
    );
    expect(coreMat.version).toBe(coreVer1);
    expect(sleeveMat.version).toBe(sleeveVer1);

    // Opening-only change refreshes Crystal sleeve (role 10) bind group without churning Base core (role 3)
    updateArenaPropEmissiveMaterials(
      targets,
      { ...REST_PROPS, redBaseHp: 2500, redBaseOpening: 0.5 },
      0.4,
      tracker,
      null,
    );
    expect(coreMat.version).toBe(coreVer1);
    expect(sleeveMat.version).toBeGreaterThan(sleeveVer1);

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
});
