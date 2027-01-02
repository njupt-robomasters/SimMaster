import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { describe, expect, it } from 'vitest';
import { formatReticleTelemetry } from '@/ui/hud/HeatReticleCanvas';
import { deriveLiveRefereeValues } from '@/ui/panels/oscilloscope/refereeSignalCatalog';
import {
  BallisticsEngine,
  buildBaseTarget,
  buildOutpostTarget,
  buildPowerRuneTarget,
  computeAutoAimSolution,
  computeQuadraticDragFactor,
  DEFAULT_BALLISTICS_SETTINGS,
  dragFactorForAmmo,
  LocalClockIsolator,
  MATCH_STAGE,
  predictArmorPlateFrame,
  PROJECTILE_42MM_CD_DIMPLED,
  PROJECTILE_42MM_DIAMETER_M,
  PROJECTILE_42MM_DRAG_FACTOR,
  PROJECTILE_42MM_MASS_KG,
  PROJECTILE_42MM_RADIUS_M,
  PROJECTILE_42MM_SHORE_HARDNESS_HA,
  quatFromAxisAngle,
  restitutionForMaterial,
  sampleDispersedVelocity,
  STANDARD_AIR_DENSITY_KG_M3,
  stepBallisticKinematics,
  tangentialFrictionForAmmo,
  vec3,
  WebLocalSession,
  type CombatTarget,
} from '../index';

describe('BallisticsEngine — 1 ms Physics, Dispersion, 0x0206 Armor Hit & AutoAim', () => {
  it('uses the same 42 mm ammunition profile for drag and rendering after arena changes', () => {
    const engine = new BallisticsEngine();
    for (const arena of ['rmuc2027_7v7', 'rmul2027_3v3'] as const) {
      engine.clear();
      engine.configureArena(arena);
      const luminous = arena === 'rmuc2027_7v7';
      const mass = luminous ? .0445 : .041;
      expect(engine.config.mass42mmKg).toBe(mass);
      expect(engine.config.dragCoefficient42mm).toBeCloseTo(
        computeQuadraticDragFactor(PROJECTILE_42MM_RADIUS_M, mass, PROJECTILE_42MM_CD_DIMPLED), 10,
      );
      engine.spawnProjectile(1, vec3(0, 0, 1), vec3(1, 0, 0), 16, '42mm');
      engine.spawnProjectile(3, vec3(0, 0, 1), vec3(1, 0, 0), 24, '17mm');
      expect(engine.getRenderProjectiles()).toMatchObject([
        { caliberMm: 42, luminous }, { caliberMm: 17, luminous: true },
      ]);
    }
  });

  it('integrates gravity (9.7833 m/s²) + aerodynamic drag and settles floor shots to resting state', () => {
    const engine = new BallisticsEngine();
    const shot = engine.spawnProjectile(3, vec3(0, 0, 1.0), vec3(1, 0, 0), 10.0, '17mm');
    expect(shot.isResting).toBe(false);

    // Check 1 ms kinematics drops under official gravity (9.7833 m/s²) & slows under quadratic drag
    const oneStep = stepBallisticKinematics(vec3(0, 0, 1), vec3(24, 0, 0), 0.001, engine.config);
    expect(oneStep.velocity.x).toBeLessThan(24);
    expect(oneStep.velocity.z).toBeCloseTo(-9.7833 * 0.001, 6);

    // Advance until shot hits floor, bounces, and comes to rest
    for (let i = 0; i < 120; i++) {
      engine.step(0.02, [], { halfWidthX: 20, halfDepthY: 20 });
    }
    const restingShot = engine.activeProjectiles.find((p) => p.id === shot.id);
    expect(restingShot?.hasImpacted).toBe(true);
    expect(restingShot?.bounceCount).toBeGreaterThanOrEqual(1);
    expect(restingShot?.isResting).toBe(true);
    expect(restingShot?.velocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(restingShot!.position.z).toBeLessThan(0.05);
  });

  it('models official 42mm Heavy (重装) dimpled golf-ball TPE physics (42.5mm, 41g, Cd=0.38, Shore 90HA bounce & roll-out)', () => {
    // 1. Exact official physical constants
    expect(PROJECTILE_42MM_DIAMETER_M).toBeCloseTo(0.0425, 6);
    expect(PROJECTILE_42MM_RADIUS_M).toBeCloseTo(0.02125, 6);
    expect(PROJECTILE_42MM_MASS_KG).toBeCloseTo(0.041, 6);
    expect(PROJECTILE_42MM_SHORE_HARDNESS_HA).toBe(90);
    expect(PROJECTILE_42MM_CD_DIMPLED).toBeCloseTo(0.38, 6);
    expect(DEFAULT_BALLISTICS_SETTINGS.collisionRadius42mmM).toBeCloseTo(0.02125, 6);
    expect(DEFAULT_BALLISTICS_SETTINGS.mass42mmKg).toBeCloseTo(0.041, 6);
    expect(DEFAULT_BALLISTICS_SETTINGS.aerodynamicCd42mm).toBeCloseTo(0.38, 6);

    const expectedDragK42 =
      (STANDARD_AIR_DENSITY_KG_M3 * 0.38 * Math.PI * 0.02125 * 0.02125) / (2 * 0.041);
    expect(PROJECTILE_42MM_DRAG_FACTOR).toBeCloseTo(expectedDragK42, 8);
    expect(computeQuadraticDragFactor(0.02125, 0.041, 0.38)).toBeCloseTo(expectedDragK42, 8);
    expect(dragFactorForAmmo('42mm', DEFAULT_BALLISTICS_SETTINGS)).toBeCloseTo(expectedDragK42, 8);
    expect(dragFactorForAmmo('42mm', DEFAULT_BALLISTICS_SETTINGS)).toBeLessThan(
      dragFactorForAmmo('17mm', DEFAULT_BALLISTICS_SETTINGS) * 0.5,
    );

    // 2. Dimpled 41g 42.5mm golf ball retains significantly more velocity in flight than 17mm TPU
    let p17 = vec3(0, 0, 2.0);
    let v17 = vec3(16.0, 0, 0);
    let p42 = vec3(0, 0, 2.0);
    let v42 = vec3(16.0, 0, 0);
    for (let i = 0; i < 500; i++) {
      const s17 = stepBallisticKinematics(p17, v17, 0.001, DEFAULT_BALLISTICS_SETTINGS, '17mm');
      p17 = s17.position;
      v17 = s17.velocity;
      const s42 = stepBallisticKinematics(p42, v42, 0.001, DEFAULT_BALLISTICS_SETTINGS, '42mm');
      p42 = s42.position;
      v42 = s42.velocity;
    }
    expect(v42.x).toBeGreaterThan(v17.x + 1.0);
    expect(p42.x).toBeGreaterThan(p17.x + 0.25);

    // 3. Shore 90HA TPE has crisper elastic rebound & lower tangential/rolling friction than soft 17mm TPU
    expect(restitutionForMaterial('ground', DEFAULT_BALLISTICS_SETTINGS, '42mm')).toBeGreaterThan(
      restitutionForMaterial('ground', DEFAULT_BALLISTICS_SETTINGS, '17mm'),
    );
    expect(restitutionForMaterial('wall', DEFAULT_BALLISTICS_SETTINGS, '42mm')).toBeGreaterThan(
      restitutionForMaterial('wall', DEFAULT_BALLISTICS_SETTINGS, '17mm'),
    );
    expect(tangentialFrictionForAmmo('42mm', DEFAULT_BALLISTICS_SETTINGS)).toBeLessThan(
      tangentialFrictionForAmmo('17mm', DEFAULT_BALLISTICS_SETTINGS),
    );

    // Drop test: 42mm Shore 90HA rebounds visibly higher off arena floor than 17mm TPU
    const eng17 = new BallisticsEngine();
    const eng42 = new BallisticsEngine();
    const drop17 = eng17.spawnProjectile(3, vec3(0, 0, 1.0), vec3(0, 0, -1), 0.1, '17mm');
    const drop42 = eng42.spawnProjectile(1, vec3(0, 0, 1.0), vec3(0, 0, -1), 0.1, '42mm');
    let apex17 = 0;
    let apex42 = 0;
    const bounds = { halfWidthX: 20, halfDepthY: 20 };
    for (let i = 0; i < 1200; i++) {
      eng17.step(0.001, [], bounds);
      eng42.step(0.001, [], bounds);
      if (drop17.bounceCount === 1) apex17 = Math.max(apex17, drop17.position.z);
      if (drop42.bounceCount === 1) apex42 = Math.max(apex42, drop42.position.z);
    }
    expect(apex42).toBeGreaterThan(apex17 + 0.1);

    // Horizontal shot rolls out realistically on floor and settles cleanly to isResting at z ≈ 0.02125m
    const rollEng = new BallisticsEngine();
    const heavyShot = rollEng.spawnProjectile(1, vec3(0, 0, 0.8), vec3(1, 0, 0), 10.0, '42mm');
    const airborneRender = rollEng.getRenderProjectiles().find((p) => p.id === heavyShot.id)!;
    expect(airborneRender.luminous).toBe(false);
    expect(airborneRender.caliberMm).toBe(42);
    expect(airborneRender.isResting).toBe(false);

    let firstBounceX = -1;
    for (let i = 0; i < 200; i++) {
      rollEng.step(0.02, [], bounds);
      if (firstBounceX < 0 && heavyShot.bounceCount >= 1) {
        firstBounceX = heavyShot.position.x;
      }
    }
    const restingShot = rollEng.activeProjectiles.find((p) => p.id === heavyShot.id);
    expect(restingShot).toBeDefined();
    expect(restingShot?.isResting).toBe(true);
    expect(restingShot!.position.z).toBeCloseTo(0.02125, 3);
    // Rolls noticeably beyond first bounce point
    expect(restingShot!.position.x).toBeGreaterThan(firstBounceX + 4.0);
    const restingRender = rollEng.getRenderProjectiles().find((p) => p.id === heavyShot.id)!;
    expect(restingRender.luminous).toBe(false);
    expect(restingRender.caliberMm).toBe(42);
    expect(restingRender.isResting).toBe(true);
  });

  it('applies Gaussian speed variance and angular dispersion driven by RobotParameters', () => {
    let state = 12345;
    const rng = () => {
      state = (state * 16807) % 2147483647;
      return state / 2147483647;
    };
    const speeds: number[] = [];
    const lateralOffsets: number[] = [];
    for (let i = 0; i < 60; i++) {
      const v = sampleDispersedVelocity(
        vec3(1, 0, 0),
        24.0,
        { projectileSpeedRangeMps: 1.2, dispersionDistanceM: 10 },
        rng,
      );
      speeds.push(Math.hypot(v.x, v.y, v.z));
      lateralOffsets.push(Math.hypot(v.y, v.z));
      expect(10 * Math.hypot(v.y, v.z) / v.x).toBeLessThanOrEqual(0.0555);
    }
    const minSpeed = Math.min(...speeds);
    const maxSpeed = Math.max(...speeds);
    expect(maxSpeed - minSpeed).toBeGreaterThan(0.1);
    expect(minSpeed).toBeGreaterThanOrEqual(23.4);
    expect(maxSpeed).toBeLessThanOrEqual(24.6);
    expect(Math.max(...lateralOffsets)).toBeGreaterThan(0.01);
  });

  it('detects 2027 0x0206 octagonal armor plate hit with exact armorId and local (hitPosXMm, hitPosYMm)', () => {
    const engine = new BallisticsEngine();
    const target: CombatTarget = {
      targetId: 103,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(4.0, 0.0, 0.3),
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.25,
      hullHeightM: 0.5,
      isAlive: true,
      armorPlates: [
        {
          armorId: 2,
          localCenterM: vec3(-0.3, 0, 0),
          localNormal: vec3(-1, 0, 0),
          ...ARMOR_HIT_AREA,
        },
      ],
    };

    // Aim slightly upward to compensate ~0.15s gravity drop (~0.11m), offset +0.025m in Y
    engine.spawnProjectile(3, vec3(0, 0.025, 0.36), vec3(1, 0, 0.01), 24.0, '17mm');
    const allHits = [];
    for (let i = 0; i < 40; i++) {
      allHits.push(...engine.step(0.01, [target], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(allHits.length).toBe(1);
    const hit = allHits[0];
    expect(hit.targetId).toBe(103);
    expect(hit.armorId).toBe(2);
    expect(hit.impactNormalSpeedMps).toBeGreaterThan(18);
    // With rear normal (-1, 0, 0), a +25 mm Y offset is 55.5 - 25 mm from the left edge.
    expect(hit.hitPosXMm).toBe(31);
    expect(hit.hitPosYMm).toBeGreaterThanOrEqual(0);
    expect(hit.hitPosYMm).toBeLessThanOrEqual(96);

    // Back-face hit on an armor plate (even with hullRadiusM = 0) bounces harmlessly & never settles damage
    const backOnlyTarget: CombatTarget = { ...target, hullRadiusM: 0 };
    engine.spawnProjectile(3, vec3(5.0, 0, 0.3), vec3(-1, 0, 0), 24.0, '17mm');
    const backHits = [];
    for (let i = 0; i < 30; i++) {
      backHits.push(...engine.step(0.01, [backOnlyTarget], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(backHits).toHaveLength(0);

    // Bouncing 42mm projectile hitting floor first MUST NOT deal damage after rebound
    const reboundTarget: CombatTarget = {
      ...target,
      position: vec3(3.0, 0, 0.35),
      hullRadiusM: 0.25,
    };
    engine.spawnProjectile(1, vec3(0, 0, 0.3), vec3(1, 0, -0.35), 16.0, '42mm');
    const reboundHits = [];
    for (let i = 0; i < 60; i++) {
      reboundHits.push(...engine.step(0.01, [reboundTarget], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(reboundHits).toHaveLength(0);
  });

  it('rebounds 17mm and 42mm (90HA TPE) cleanly off Robot, Base Upper, Base Lower, Outpost, and Power Rune armor plates without disappearing or dealing duplicate damage', () => {
    const bounds = { halfWidthX: 25, halfDepthY: 25 };

    // 1. Robot tilted armor plate (including tunnel_sentry geometry where armor sits inside coarse hullRadiusM)
    const sentryTarget: CombatTarget = {
      targetId: 107,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(4.0, 0.0, 0.25),
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.323,
      hullHeightM: 0.383,
      isAlive: true,
      armorPlates: [
        {
          armorId: 2,
          localCenterM: vec3(-0.27688, 0, 0.04015),
          localNormal: vec3(-0.9659258, 0, 0.258819),
          ...ARMOR_HIT_AREA,
        },
      ],
    };

    const runArmorBounce = (ammo: '17mm' | '42mm', speed: number) => {
      const eng = new BallisticsEngine();
      const plateFrame = predictArmorPlateFrame(sentryTarget, sentryTarget.armorPlates[0], 0);
      const origin = vec3(plateFrame.center.x - 1.2, plateFrame.center.y, plateFrame.center.z + 0.015);
      const shot = eng.spawnProjectile(3, origin, vec3(1, 0, 0), speed, ammo);
      const hits = [];
      let reboundOutwardSpeed = -1;
      let postBouncePosDist = 0;

      for (let step = 0; step < 450; step++) {
        const stepHits = eng.step(0.01, [sentryTarget], bounds);
        hits.push(...stepHits);
        if (shot.hasHitTarget && reboundOutwardSpeed < 0) {
          reboundOutwardSpeed =
            shot.velocity.x * plateFrame.normal.x +
            shot.velocity.y * plateFrame.normal.y +
            shot.velocity.z * plateFrame.normal.z;
          // Advance 20 ms further to prove projectile is flying AWAY from plate, not trapped inside it!
          for (let k = 0; k < 2; k++) {
            hits.push(...eng.step(0.01, [sentryTarget], bounds));
          }
          postBouncePosDist =
            (shot.position.x - plateFrame.center.x) * plateFrame.normal.x +
            (shot.position.y - plateFrame.center.y) * plateFrame.normal.y +
            (shot.position.z - plateFrame.center.z) * plateFrame.normal.z;
        }
      }
      const finalShot = eng.activeProjectiles.find((p) => p.id === shot.id);
      return { hits, reboundOutwardSpeed, postBouncePosDist, finalShot };
    };

    const r17 = runArmorBounce('17mm', 24.0);
    const r42 = runArmorBounce('42mm', 16.0);

    // Strictly ONE armor hit event, projectile stays active & bounces away along plate normal, then rests on floor!
    expect(r17.hits).toHaveLength(1);
    expect(r17.hits[0].armorId).toBe(2);
    expect(r17.reboundOutwardSpeed).toBeGreaterThan(7.0); // ~24 * 0.966 * 0.38 ≈ 8.8 m/s
    expect(r17.postBouncePosDist).toBeGreaterThan(0.12); // flew >= 12 cm away in 20 ms
    expect(r17.finalShot).toBeDefined();
    expect(r17.finalShot?.hasHitTarget).toBe(true);
    expect(r17.finalShot?.isResting).toBe(true);

    expect(r42.hits).toHaveLength(1);
    expect(r42.hits[0].armorId).toBe(2);
    expect(r42.reboundOutwardSpeed).toBeGreaterThan(6.5); // ~16 * 0.966 * 0.50 ≈ 7.7 m/s (firmer 90HA TPE)
    expect(r42.reboundOutwardSpeed / 16.0).toBeGreaterThan(r17.reboundOutwardSpeed / 24.0);
    expect(r42.postBouncePosDist).toBeGreaterThan(0.12);
    expect(r42.finalShot).toBeDefined();
    expect(r42.finalShot?.hasHitTarget).toBe(true);
    expect(r42.finalShot?.isResting).toBe(true);

    // 2. Base Upper Armor (#0, inclined 62.5° upward) & Base Lower Armor (#3, open) — MUST bounce cleanly, NEVER vanish!
    const redBaseOpen = buildBaseTarget('red', 1.0, true);
    for (const plateId of [0, 3] as const) {
      for (const ammo of ['17mm', '42mm'] as const) {
        const eng = new BallisticsEngine();
        const plate = redBaseOpen.armorPlates.find((p) => p.armorId === plateId)!;
        const frame = predictArmorPlateFrame(redBaseOpen, plate, 0);
        const speed = ammo === '42mm' ? 16.0 : 24.0;
        const origin = vec3(
          frame.center.x + frame.normal.x * 1.0,
          frame.center.y + frame.normal.y * 1.0,
          frame.center.z + frame.normal.z * 1.0 + 0.01,
        );
        const dir = vec3(-frame.normal.x, -frame.normal.y, -frame.normal.z);
        const shot = eng.spawnProjectile(103, origin, dir, speed, ammo);
        const hits = [];
        let bouncedVelNormal = -1;
        let clearedDistM = 0;

        for (let step = 0; step < 450; step++) {
          hits.push(...eng.step(0.01, [redBaseOpen], bounds));
          if (shot.hasHitTarget && bouncedVelNormal < 0) {
            bouncedVelNormal =
              shot.velocity.x * frame.normal.x +
              shot.velocity.y * frame.normal.y +
              shot.velocity.z * frame.normal.z;
            for (let k = 0; k < 3; k++) {
              hits.push(...eng.step(0.01, [redBaseOpen], bounds));
            }
            clearedDistM =
              (shot.position.x - frame.center.x) * frame.normal.x +
              (shot.position.y - frame.center.y) * frame.normal.y +
              (shot.position.z - frame.center.z) * frame.normal.z;
          }
        }
        expect(hits, `Base plate #${plateId} (${ammo}) hit count`).toHaveLength(1);
        expect(hits[0].armorId).toBe(plateId);
        expect(bouncedVelNormal, `Base plate #${plateId} (${ammo}) rebound speed`).toBeGreaterThan(5.0);
        expect(clearedDistM, `Base plate #${plateId} (${ammo}) rebounds clear of plate`).toBeGreaterThan(0.15);
        expect(shot.isExpired, `Base plate #${plateId} (${ammo}) must not vanish`).toBe(false);
        expect(shot.isResting, `Base plate #${plateId} (${ammo}) settles to floor rest`).toBe(true);
      }
    }

    // 3. Outpost Armor & Power Rune Blade rebound cleanly with strictly 1 hit
    const outpost = buildOutpostTarget('blue', 0, 0, true);
    const outpostFrame = predictArmorPlateFrame(outpost, outpost.armorPlates[0], 0);
    const outpostEng = new BallisticsEngine();
    const outpostShot = outpostEng.spawnProjectile(
      3,
      vec3(
        outpostFrame.center.x + outpostFrame.normal.x * 1.0,
        outpostFrame.center.y + outpostFrame.normal.y * 1.0,
        outpostFrame.center.z + outpostFrame.normal.z * 1.0 + 0.01,
      ),
      vec3(-outpostFrame.normal.x, -outpostFrame.normal.y, -outpostFrame.normal.z),
      24.0,
      '17mm',
    );
    const outpostHits = [];
    let outpostRebound = -1;
    for (let i = 0; i < 150; i++) {
      outpostHits.push(...outpostEng.step(0.01, [outpost], bounds));
      if (outpostShot.hasHitTarget && outpostRebound < 0) {
        outpostRebound =
          outpostShot.velocity.x * outpostFrame.normal.x +
          outpostShot.velocity.y * outpostFrame.normal.y +
          outpostShot.velocity.z * outpostFrame.normal.z;
      }
    }
    expect(outpostHits).toHaveLength(1);
    expect(outpostRebound).toBeGreaterThan(7.0);
    expect(outpostShot.isExpired).toBe(false);

    const rune = buildPowerRuneTarget(
      'red',
      { angle: 0, direction: 0, time: 0, amplitude: 0, frequency: 0 },
      0b11111,
    );
    const runeFrame = predictArmorPlateFrame(rune, rune.armorPlates[0], 0);
    const runeEng = new BallisticsEngine();
    const runeShot = runeEng.spawnProjectile(
      3,
      vec3(
        runeFrame.center.x + runeFrame.normal.x * 1.2,
        runeFrame.center.y + runeFrame.normal.y * 1.2,
        runeFrame.center.z + runeFrame.normal.z * 1.2 + 0.015,
      ),
      vec3(-runeFrame.normal.x, -runeFrame.normal.y, -runeFrame.normal.z),
      24.0,
      '17mm',
    );
    const runeHits = [];
    let runeRebound = -1;
    for (let i = 0; i < 150; i++) {
      runeHits.push(...runeEng.step(0.01, [rune], bounds));
      if (runeShot.hasHitTarget && runeRebound < 0) {
        runeRebound =
          runeShot.velocity.x * runeFrame.normal.x +
          runeShot.velocity.y * runeFrame.normal.y +
          runeShot.velocity.z * runeFrame.normal.z;
      }
    }
    expect(runeHits).toHaveLength(1);
    expect(runeRebound).toBeGreaterThan(7.0);
    expect(runeShot.isExpired).toBe(false);
  });

  it('computes shooter-side ballistic lead AutoAim compensating target linear velocity and spinning armor', () => {
    const target: CombatTarget = {
      targetId: 103,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(6.0, -0.5, 0.4),
      orientation: quatFromAxisAngle(vec3(0, 0, 1), 0),
      linearVelocity: vec3(0.0, 3.0, 0.0), // strafing +Y at 3 m/s
      angularVelocity: vec3(0, 0, 4.0), // spinning at 4 rad/s
      hullRadiusM: 0.28,
      hullHeightM: 0.56,
      isAlive: true,
      isEnemy: true,
      armorPlates: [
        { armorId: 0, localCenterM: vec3(0.26, 0, 0), localNormal: vec3(1, 0, 0), ...ARMOR_HIT_AREA },
        { armorId: 1, localCenterM: vec3(0, 0.26, 0), localNormal: vec3(0, 1, 0), ...ARMOR_HIT_AREA },
        { armorId: 2, localCenterM: vec3(-0.26, 0, 0), localNormal: vec3(-1, 0, 0), ...ARMOR_HIT_AREA },
        { armorId: 3, localCenterM: vec3(0, -0.26, 0), localNormal: vec3(0, -1, 0), ...ARMOR_HIT_AREA },
      ],
    };

    const solution = computeAutoAimSolution({
      shooterId: 3,
      muzzlePosition: vec3(0, 0, 0.4),
      cameraForward: vec3(1, 0, 0),
      projectileSpeedMps: 24.0,
      halfFovRad: 0.5,
      targets: [target],
      mode: 'enemy',
    });

    expect(solution).not.toBeNull();
    expect(solution!.targetId).toBe(103);
    expect(solution!.flightTimeSeconds).toBeGreaterThan(0.2);
    expect(solution!.missDistanceMm).toBeLessThan(20);
    // Must lead ahead in +Y relative to current center (-0.5m) due to +3 m/s velocity
    const plateAtZero = predictArmorPlateFrame(
      target,
      target.armorPlates.find((p) => p.armorId === solution!.armorId)!,
      0,
    );
    expect(solution!.predictedHitPosition.y).toBeGreaterThan(plateAtZero.center.y + 0.4);
    // Must aim slightly upward to compensate gravity drop over 6m
    expect(solution!.pitchRad).toBeGreaterThan(0.03);
  });
});

describe('LocalClockIsolator & WebLocalSession — Slow-Host Local-Only Slowdown Isolation', () => {
  it.each([120, 144, 165])('ignores one delayed Worker reply at %i Hz but isolates sustained overload', hz => {
    const clock = new LocalClockIsolator();
    const dt = 1 / hz;
    for (let i = 0; i < hz; i++) {
      // One stall, replayed by eight render ticks, is still one measurement.
      const stalled = i >= 10 && i < 18;
      clock.recordWorkerStep(stalled ? 80 : 9, (stalled ? 10 : i) * dt);
      expect(clock.tick(dt).localRobotDtSec).toBe(dt);
    }
    for (let i = 0; i < 4; i++) clock.recordWorkerStep(70, 1 + i * 0.04);
    expect(clock.tick(dt)).toMatchObject({ worldTimeScale: 1, isLocalSlowdownActive: true });
    for (let i = 0; i < 30; i++) clock.recordWorkerStep(4, 1.2 + i * dt);
    expect(clock.localRobotTimeScale).toBe(1);
  });

  it('proves a simulated 0.3x slow local host NEVER slows the world clock, referee countdown, or remote robots', async () => {
    // 1. Unit test LocalClockIsolator directly under simulated 0.3x slow host
    const isolator = new LocalClockIsolator({ smoothingAlpha: 1.0, budgetUtilizationRatio: 1.0 });
    const frameRealDt = 0.02; // 20 ms real frame interval (50 Hz)
    const slowStepMs = 20 / 0.3; // 66.67 ms CPU time -> 0.3x local capacity

    for (let i = 0; i < 50; i++) {
      const tick = isolator.tick(frameRealDt, slowStepMs);
      expect(tick.worldTimeScale).toBe(1.0);
      expect(tick.worldDtSec).toBeCloseTo(frameRealDt, 9);
      expect(tick.isLocalSlowdownActive).toBe(true);
      expect(tick.localRobotTimeScale).toBeCloseTo(0.3, 2);
    }
    expect(isolator.worldClockSec).toBeCloseTo(1.0, 6);
    expect(isolator.localRobotClockSec).toBeCloseTo(0.3, 2);

    // 2. Full end-to-end WebLocalSession verification (world clock, referee, remote robot vs slow local robot)
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmul2027_1v1', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    session.sendRefereeCommand('skip-to-match');
    expect(session.getLatestMatchSnapshot().stage).toBe(MATCH_STAGE.InProgress);

    // Give remote Blue 103 a constant 2.0 m/s velocity along +Y
    const fallback = session.getPhysicsBridge().getFallbackWorld();
    const initialRemote = fallback.getRobotState(103)!;
    const initialLocal = fallback.getRobotState(3)!;
    fallback.setRobotPoseDirect(
      103,
      vec3(0, 0, initialRemote.position.z),
      initialRemote.orientation,
      undefined,
      vec3(0, 2.0, 0),
    );
    fallback.setRobotPoseDirect(
      3,
      vec3(-1.5, 0, initialLocal.position.z),
      initialLocal.orientation,
    );

    // Local player holds full forward W while host CPU is 0.3x slow
    const initialPhaseRemaining = session.getLatestMatchSnapshot().phaseRemainingSeconds;
    const simRealSeconds = 1.0;
    const dt = 0.02;
    const steps = Math.round(simRealSeconds / dt);
    const simulatedSlowMs = (dt * 1000 * 0.85) / 0.3; // Triggers ~0.3x local scale

    for (let i = 0; i < steps; i++) {
      session.pushInput({
        moveForward: 1,
        moveRight: 0,
        gimbalYawDeltaRad: 0,
        gimbalPitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        jump: false,
        crouchOrFold: false,
        boostCap: false,
        cameraMode: 1,
        freeFlyUp: 0,
        freeFlyFast: false,
      });
      session.stepFrame(dt, { measuredStepMs: simulatedSlowMs });
    }

    const stats = session.getPerformanceStats();
    const snap = session.getLatestMatchSnapshot();
    const afterRemote = fallback.getRobotState(103)!;
    const afterLocal = fallback.getRobotState(3)!;

    // World clock & referee countdown progressed at EXACTLY 1.0x real time (1.0s elapsed)
    expect(stats.worldTimeScale).toBe(1.0);
    expect(stats.isLocalSlowdownActive).toBe(true);
    expect(stats.localRobotTimeScale).toBeLessThan(0.45);
    expect(snap.elapsedSeconds).toBeCloseTo(1.0, 4);
    expect(initialPhaseRemaining - snap.phaseRemainingSeconds).toBeCloseTo(1.0, 4);

    // Remote robot 103 moved full 2.0 m/s * 1.0 s = 2.0 m at 1.0x real time!
    expect(afterRemote.position.y).toBeCloseTo(2.0, 2);

    // Local robot 3 was throttled by ~0.3x (moved much less than 3.4 m/s * 1.0s)
    const localTravel = Math.hypot(
      afterLocal.position.x - -1.5,
      afterLocal.position.y - 0,
    );
    expect(localTravel).toBeGreaterThan(0.1);
    expect(localTravel).toBeLessThan(1.5);

    session.dispose();
  });

  it('outputs all 5 camera modes and computes industrialCamera strictly from robot.json mounts', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'tunnel_sentry', 7);

    for (const mode of [1, 2, 3, 4, 5] as const) {
      session.pushInput({
        moveForward: mode === 5 ? 1 : 0,
        moveRight: 0,
        gimbalYawDeltaRad: 0.05,
        gimbalPitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        jump: false,
        crouchOrFold: mode === 1, // test fold linkage on tunnel_sentry
        boostCap: false,
        cameraMode: mode,
        freeFlyUp: mode === 5 ? 1 : 0,
        freeFlyFast: mode === 5,
      });
      session.stepFrame(0.05);
      const frame = session.getLatestRenderFrame();
      expect(frame.cameraMode).toBe(mode);
      expect(frame.mainCamera).toBeDefined();
      expect(frame.industrialCamera).toBeDefined();
      expect(Number.isFinite(frame.industrialCamera!.position.x)).toBe(true);
      expect(Number.isFinite(frame.industrialCamera!.position.z)).toBe(true);
    }

    session.dispose();
  });

  it('hits upper Outpost armor plate (#2 at z=1.21m), freezes simulation on Pause, and clears warmup projectiles/props on InProgress & reset_match', async () => {
    // 1. Outpost upper armor plate (#2) MUST NOT be culled by broad-phase sphere
    const outpost = buildOutpostTarget('blue', 0, 0, true);
    const upperPlate = outpost.armorPlates.find((p) => p.armorId === 2)!;
    const plateFrame = predictArmorPlateFrame(outpost, upperPlate, 0);
    const engine = new BallisticsEngine();
    const origin = vec3(
      plateFrame.center.x + plateFrame.normal.x * 1.5,
      plateFrame.center.y + plateFrame.normal.y * 1.5,
      plateFrame.center.z + plateFrame.normal.z * 1.5 + 0.02,
    );
    const dir = vec3(-plateFrame.normal.x, -plateFrame.normal.y, -plateFrame.normal.z);
    engine.spawnProjectile(3, origin, dir, 24.0, '17mm');
    const hits = [];
    for (let i = 0; i < 15; i++) {
      hits.push(...engine.step(0.01, [outpost], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(hits.some((h) => h.targetId === 111 && h.armorId === 2)).toBe(true);

    // 2. WebLocalSession: Pause freezes robot motion & projectiles; skip-to-match & reset_match clear warmup projectiles & base opening
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    session.applyPropOverride({ redBaseOpening: 1, blueBaseOpening: 1 });
    session.getBallisticsEngine().spawnProjectile(3, vec3(0, 0, 1), vec3(-1, 0, 0), 24, '17mm');
    expect(session.getBallisticsEngine().activeProjectiles.length).toBe(1);

    session.sendRefereeCommand('skip-to-match');
    expect(session.getBallisticsEngine().activeProjectiles.length).toBe(0);

    session.sendRefereeCommand('pause');
    const fb = session.getPhysicsBridge().getFallbackWorld();
    const posBeforePause = { ...fb.getRobotState(3)!.position };
    session.pushInput({
      moveForward: 1,
      moveRight: 0,
      gimbalYawDeltaRad: 0.2,
      gimbalPitchDeltaRad: 0,
      firePrimary: true,
      fireSecondary: false,
      spinTop: false,
      jump: false,
      crouchOrFold: false,
      boostCap: false,
      cameraMode: 1,
      freeFlyUp: 0,
      freeFlyFast: false,
    });
    session.stepFrame(0.1);
    expect(fb.getRobotState(3)!.position).toEqual(posBeforePause);
    expect(session.getBallisticsEngine().activeProjectiles.length).toBe(0);

    session.sendRefereeCommand('reset_match');
    expect(session.getLatestRenderFrame().props.redBaseOpening).toBe(0);
    expect(session.getLatestRenderFrame().props.blueBaseOpening).toBe(0);
    session.dispose();
  });

  it('applies 1:1 native speed spread & angular dispersion per shot, updates HUD/0x0207 telemetry, and resets to dash (-) on reset_robot, reset_match, match start, and arena switch', async () => {
    let seed = 987654321;
    const rng = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };

    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
      rng,
      robotParameters: {
        projectileMuzzleSpeedMps: 24.0,
        projectileSpeedRangeMps: 1.0,
        dispersionDistanceM: 10,
        directControlFireRateHz: 25,
        directControlHeatProtectionEnabled: false,
      },
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);

    // 1. Initial unfired state: muzzleSpeedMps = 0, FPV reticle displays '-'
    const initialSnap = session.getLatestMatchSnapshot();
    expect(initialSnap.muzzleSpeedMps).toBe(0);
    expect(initialSnap.robots.find((r) => r.robotId === 3)?.lastShotSpeedMps).toBe(0);
    expect(formatReticleTelemetry(initialSnap.robots.find((r) => r.robotId === 3), initialSnap.muzzleSpeedMps).speedText).toBe('-');

    // Remote shot by Blue 103 MUST NOT overwrite local Red 3's unfired '-' telemetry
    session.spawnRemoteProjectile({
      shooterId: 103,
      position: vec3(-5, 0, 0.5),
      velocity: vec3(24.65, 0, 0),
      ammoType: '17mm',
    });
    const afterRemoteSnap = session.getLatestMatchSnapshot();
    expect(afterRemoteSnap.muzzleSpeedMps).toBe(0);
    expect(afterRemoteSnap.robots.find((r) => r.robotId === 103)?.lastShotSpeedMps).toBeCloseTo(24.65, 4);

    // 2. Fire 15 shots with speedRange=1.0 & dispersionDistanceM=10 -> varying sampled speeds & directions
    const firedShots: Array<{ speed: number; dir: { x: number; y: number; z: number }; snapSpeed: number; oscSpeed: number }> = [];
    const unsub = session.subscribeShotFired((shot) => {
      const mag = Math.hypot(shot.velocity.x, shot.velocity.y, shot.velocity.z);
      firedShots.push({
        speed: mag,
        dir: { x: shot.velocity.x / mag, y: shot.velocity.y / mag, z: shot.velocity.z / mag },
        snapSpeed: 0,
        oscSpeed: 0,
      });
    });

    const fireInput = {
      moveForward: 0,
      moveRight: 0,
      gimbalYawDeltaRad: 0,
      gimbalPitchDeltaRad: 0,
      firePrimary: true,
      fireSecondary: false,
      spinTop: false,
      jump: false,
      crouchOrFold: false,
      boostCap: false,
      cameraMode: 1 as const,
      freeFlyUp: 0,
      freeFlyFast: false,
    };

    for (let i = 0; i < 15; i++) {
      const prevCount = firedShots.length;
      session.pushInput(fireInput);
      session.stepFrame(0.05);
      expect(firedShots.length).toBe(prevCount + 1);
      const snap = session.getLatestMatchSnapshot();
      const last = firedShots[firedShots.length - 1];
      last.snapSpeed = snap.muzzleSpeedMps;
      const refVals = deriveLiveRefereeValues({
        matchSnapshot: snap,
        selectedRobotId: 3,
        perfStats: session.getPerformanceStats(),
        mcuBoards: [],
        controlSource: 'direct',
        timeSec: i * 0.05,
      });
      last.oscSpeed = refVals.initial_speed;
    }

    // Every shot's snapshot.muzzleSpeedMps & 0x0207.initial_speed match actual sampled projectile speed
    const roundedSpeeds = firedShots.map((s) => Math.round(s.speed * 10000) / 10000);
    for (let i = 0; i < firedShots.length; i++) {
      expect(firedShots[i].snapSpeed).toBeCloseTo(roundedSpeeds[i], 4);
      expect(firedShots[i].oscSpeed).toBeCloseTo(roundedSpeeds[i], 4);
      // Native BallisticDispersion: truncated ±3σ around 24.0 with sigma = 1.0/6 => [23.5, 24.5]
      expect(firedShots[i].speed).toBeGreaterThanOrEqual(23.5);
      expect(firedShots[i].speed).toBeLessThanOrEqual(24.5);
    }
    expect(new Set(roundedSpeeds).size).toBeGreaterThanOrEqual(10);
    expect(new Set(firedShots.map((s) => s.snapSpeed.toFixed(1))).size).toBeGreaterThanOrEqual(3);

    // Angular cone dispersion genuinely varies shot direction when dispersionDistanceM > 0
    let maxAngularDiffRad = 0;
    for (let i = 1; i < firedShots.length; i++) {
      const a = firedShots[0].dir;
      const b = firedShots[i].dir;
      const dot = Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z));
      maxAngularDiffRad = Math.max(maxAngularDiffRad, Math.acos(dot));
    }
    expect(maxAngularDiffRad).toBeGreaterThan(0.001);

    // 3. Zero speedRange & zero dispersionDistanceM => exact nominal speed & exact aim direction
    session.setRobotParameters({ projectileSpeedRangeMps: 0, dispersionDistanceM: 0 });
    const zeroStart = firedShots.length;
    for (let i = 0; i < 3; i++) {
      session.pushInput(fireInput);
      session.stepFrame(0.05);
    }
    const zeroShots = firedShots.slice(zeroStart);
    expect(zeroShots.length).toBe(3);
    for (const s of zeroShots) {
      expect(s.speed).toBeCloseTo(24.0, 5);
      expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(24);
      const dot =
        zeroShots[0].dir.x * s.dir.x + zeroShots[0].dir.y * s.dir.y + zeroShots[0].dir.z * s.dir.z;
      expect(dot).toBeGreaterThan(0.999999);
    }

    // 4. reset_robot clears Red 3 back to 0 ('-') without disturbing Blue 103
    session.applyRefereeCommand('reset_robot', 3);
    const afterResetRobot = session.getLatestMatchSnapshot();
    expect(afterResetRobot.muzzleSpeedMps).toBe(0);
    expect(afterResetRobot.robots.find((r) => r.robotId === 3)?.lastShotSpeedMps).toBe(0);
    expect(afterResetRobot.robots.find((r) => r.robotId === 103)?.lastShotSpeedMps).toBeCloseTo(24.65, 4);
    expect(formatReticleTelemetry(afterResetRobot.robots.find((r) => r.robotId === 3), afterResetRobot.muzzleSpeedMps).speedText).toBe('-');

    // 5. Firing during warmup then entering official match (InProgress) clears back to 0 ('-')
    session.setRobotParameters({ projectileSpeedRangeMps: 1.0, dispersionDistanceM: 10 });
    session.pushInput(fireInput);
    session.stepFrame(0.05);
    expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBeGreaterThan(0);

    session.applyRefereeCommand('skip-to-match');
    expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(0);
    expect(session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.lastShotSpeedMps).toBe(0);

    // 6. Firing in official match with spread across 25.0 m/s limit triggers real overspeed penalty, and reset_match clears all
    session.applyRefereeCommand('add-gold', 1, 500);
    session.getRefereeEngine().updateField(new Map([[3, { x: 12, y: 5.5, z: 0 }]]));
    expect(session.getRefereeEngine().buyAmmo(3, { amount: 100 })).toBe(true);
    session.setRobotParameters({ projectileMuzzleSpeedMps: 25.0, projectileSpeedRangeMps: 2.0, dispersionDistanceM: 0 });
    let hitOverspeed = false;
    for (let i = 0; i < 20 && !hitOverspeed; i++) {
      session.pushInput(fireInput);
      session.stepFrame(0.05);
      const r3 = session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      if (r3.fireLockRemainingSeconds > 0) {
        expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBeGreaterThan(25.0);
        hitOverspeed = true;
      }
    }
    expect(hitOverspeed).toBe(true);

    session.applyRefereeCommand('reset_match');
    const afterMatchReset = session.getLatestMatchSnapshot();
    expect(afterMatchReset.muzzleSpeedMps).toBe(0);
    expect(afterMatchReset.robots.every((r) => (r.lastShotSpeedMps ?? 0) === 0)).toBe(true);

    // 7. Arena switch to 42mm Heavy (#1) clears speed to 0 ('-') and applies speed spread to 42mm shots
    await session.startArena('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
    session.setRobotParameters({ projectileMuzzleSpeedMps: 16.0, projectileSpeedRangeMps: 1.0, dispersionDistanceM: 10 });
    expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(0);
    const heavyStart = firedShots.length;
    const releaseInput = { ...fireInput, firePrimary: false };
    for (let i = 0; i < 6; i++) {
      session.pushInput(fireInput);
      session.stepFrame(0.05);
      session.pushInput(releaseInput);
      session.stepFrame(0.05);
    }
    const heavyShots = firedShots.slice(heavyStart);
    expect(heavyShots.length).toBe(6);
    for (const s of heavyShots) {
      expect(s.speed).toBeGreaterThanOrEqual(15.5);
      expect(s.speed).toBeLessThanOrEqual(16.5);
    }
    expect(new Set(heavyShots.map((s) => Math.round(s.speed * 10000) / 10000)).size).toBeGreaterThanOrEqual(4);

    unsub();
    session.dispose();
  });

  it('enforces per-plate 50 ms armor debounce across distinct shooters and clamps huge background-tab dt to 0.25 s', () => {
    const engine = new BallisticsEngine();
    const bounds = { halfWidthX: 20, halfDepthY: 20 };
    const target: CombatTarget = {
      targetId: 103,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(4.0, 0.0, 0.35),
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.25,
      hullHeightM: 0.5,
      isAlive: true,
      armorPlates: [
        {
          armorId: 2,
          localCenterM: vec3(-0.3, 0, 0),
          localNormal: vec3(-1, 0, 0),
          ...ARMOR_HIT_AREA,
        },
        {
          armorId: 1,
          localCenterM: vec3(0, 0.3, 0),
          localNormal: vec3(0, 1, 0),
          ...ARMOR_HIT_AREA,
        },
      ],
    };

    // Two DIFFERENT shooters (Red 3 and Red 4) hit the SAME physical plate (target 103, armorId 2) within 10 ms (< 50 ms)
    engine.spawnProjectile(3, vec3(3.1, 0, 0.355), vec3(1, 0, 0), 25.0, '17mm');
    engine.spawnProjectile(4, vec3(2.9, 0, 0.355), vec3(1, 0, 0), 25.0, '17mm');
    const burstHits = [];
    for (let i = 0; i < 40; i++) {
      burstHits.push(...engine.step(0.001, [target], bounds));
    }
    expect(burstHits).toHaveLength(1);
    expect(burstHits[0].targetId).toBe(103);
    expect(burstHits[0].armorId).toBe(2);

    // Distinct plate (armorId 1) on the same target IS immediately hittable inside the 50 ms window
    engine.spawnProjectile(4, vec3(4.0, 0.9, 0.355), vec3(0, -1, 0), 25.0, '17mm');
    const otherPlateHits = [];
    for (let i = 0; i < 30; i++) {
      otherPlateHits.push(...engine.step(0.001, [target], bounds));
    }
    expect(otherPlateHits).toHaveLength(1);
    expect(otherPlateHits[0].armorId).toBe(1);

    // After >= 50 ms elapses, plate 2 accepts another hit cleanly
    engine.step(0.06, [], bounds);
    engine.spawnProjectile(4, vec3(3.1, 0, 0.355), vec3(1, 0, 0), 25.0, '17mm');
    const afterCooldownHits = [];
    for (let i = 0; i < 30; i++) {
      afterCooldownHits.push(...engine.step(0.001, [target], bounds));
    }
    expect(afterCooldownHits).toHaveLength(1);
    expect(afterCooldownHits[0].shooterId).toBe(4);
    expect(afterCooldownHits[0].armorId).toBe(2);

    // Background-tab huge dt (e.g. 3600s) MUST clamp to 0.25s without freezing main thread!
    engine.clear();
    const longShot = engine.spawnProjectile(3, vec3(0, 0, 5.0), vec3(1, 0, 0), 10.0, '17mm');
    const t0 = performance.now();
    engine.step(3600, [], bounds);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
    expect(longShot.ageSeconds).toBeCloseTo(0.25, 5);
  });
});
