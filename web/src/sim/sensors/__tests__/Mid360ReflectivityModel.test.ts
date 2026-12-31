import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MID360_SENSOR_CONFIG,
  MID360_TAG_CONFIDENCE,
  MID360_TAG_RETURN,
  Mid360ReflectivityModel,
  RMUC_905NM_MATERIAL_PRESETS,
  applyNearRangeSaturation,
  computeBaseReflectivity905nm,
  computeCosIncidence,
  computeIntensityNoiseSigma,
  computeSchlickFresnel,
  computeSnrAndDropout,
  createMid360Rng,
  decodeMid360PointTag,
  encodeMid360PointTag,
  evaluateMid360LayeredRay,
  evaluateMid360Reflectivity,
  fitMaterialFromRealScans,
  mergeCalibrationOverrides,
  validateNir905Params,
  type Mid360ConfidenceLevel,
  type Mid360ReturnIndex,
  type Nir905MaterialParams,
  type Rmuc905nmMaterialId,
} from '../Mid360ReflectivityModel';
import * as CalibrationUtils from '../Mid360CalibrationUtils';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const NIR905_JSON_PATH = path.join(REPO_ROOT, 'scripts/assets/nir905-materials.json');

describe('Mid360ReflectivityModel — JSON single-source sync & re-export parity', () => {
  it('matches scripts/assets/nir905-materials.json presets 1:1 (keys & all numeric fields)', () => {
    expect(fs.existsSync(NIR905_JSON_PATH)).toBe(true);
    const jsonDoc = JSON.parse(fs.readFileSync(NIR905_JSON_PATH, 'utf8')) as {
      schemaVersion: number;
      wavelengthNm: number;
      presets: Record<string, Nir905MaterialParams>;
    };

    expect(jsonDoc.schemaVersion).toBe(1);
    expect(jsonDoc.wavelengthNm).toBe(905);

    const tsKeys = Object.keys(RMUC_905NM_MATERIAL_PRESETS).sort();
    const jsonKeys = Object.keys(jsonDoc.presets).sort();
    expect(tsKeys).toEqual(jsonKeys);
    expect(tsKeys).toContain('matte_black_polycarbonate');

    expect(Object.isFrozen(RMUC_905NM_MATERIAL_PRESETS)).toBe(true);
    for (const key of tsKeys) {
      const tsPreset = RMUC_905NM_MATERIAL_PRESETS[key as Rmuc905nmMaterialId];
      const jsonPreset = jsonDoc.presets[key];
      expect(Object.isFrozen(tsPreset)).toBe(true);
      expect(tsPreset).toEqual(jsonPreset);
      expect(validateNir905Params(tsPreset)).toEqual(jsonPreset);
    }
  });

  it('re-exports 100% of Mid360CalibrationUtils runtime symbols identically', () => {
    expect(validateNir905Params).toBe(CalibrationUtils.validateNir905Params);
    expect(mergeCalibrationOverrides).toBe(CalibrationUtils.mergeCalibrationOverrides);
    expect(fitMaterialFromRealScans).toBe(CalibrationUtils.fitMaterialFromRealScans);
  });
});

describe('Mid360ReflectivityModel — SDK2 tag byte bitfields', () => {
  it('round-trips every valid (returnIndex, spatialConfidence, intensityConfidence) combination with reserved bits 0', () => {
    const returnIndices: Mid360ReturnIndex[] = [
      MID360_TAG_RETURN.FIRST,
      MID360_TAG_RETURN.SECOND,
      MID360_TAG_RETURN.THIRD,
      MID360_TAG_RETURN.FOURTH,
    ];
    const confidenceLevels: Mid360ConfidenceLevel[] = [
      MID360_TAG_CONFIDENCE.NORMAL,
      MID360_TAG_CONFIDENCE.MODERATE_NOISE,
      MID360_TAG_CONFIDENCE.HIGH_NOISE,
    ];

    for (const returnIndex of returnIndices) {
      for (const spatialConfidence of confidenceLevels) {
        for (const intensityConfidence of confidenceLevels) {
          const encoded = encodeMid360PointTag({
            returnIndex,
            spatialConfidence,
            intensityConfidence,
          });
          expect(encoded).toBeGreaterThanOrEqual(0);
          expect(encoded).toBeLessThanOrEqual(0x3f);
          expect(encoded & 0xc0).toBe(0);
          expect(encoded).toBe((returnIndex << 4) | (spatialConfidence << 2) | intensityConfidence);

          const decoded = decodeMid360PointTag(encoded);
          expect(decoded).toEqual({
            reserved: 0,
            returnIndex,
            spatialConfidence,
            intensityConfidence,
          });
        }
      }
    }

    expect(encodeMid360PointTag({})).toBe(0);
    // Decode handles arbitrary raw byte including non-zero reserved bits
    expect(decodeMid360PointTag(0b11_10_01_10)).toEqual({
      reserved: 3,
      returnIndex: 2,
      spatialConfidence: 1,
      intensityConfidence: 2,
    });
  });
});

describe('Mid360ReflectivityModel — deterministic PRNG', () => {
  it('produces bit-identical sequences for identical seeds and distinct sequences for different seeds', () => {
    const a = createMid360Rng(0x20270905);
    const b = createMid360Rng(0x20270905);
    const c = createMid360Rng(0x20270906);

    const seqA: number[] = [];
    const seqB: number[] = [];
    const seqC: number[] = [];
    const gA: number[] = [];
    const gB: number[] = [];

    for (let i = 0; i < 200; i++) {
      seqA.push(a.next());
      seqB.push(b.next());
      seqC.push(c.next());
      gA.push(a.nextGaussian());
      gB.push(b.nextGaussian());
    }

    expect(seqA).toEqual(seqB);
    expect(gA).toEqual(gB);
    expect(seqA).not.toEqual(seqC);
  });

  it('draws uniform [0, 1) and standard normal N(0, 1) samples accurately', () => {
    const rng = createMid360Rng(1337);
    const N = 4000;
    let sumU = 0;
    let sumG = 0;
    let sumG2 = 0;

    for (let i = 0; i < N; i++) {
      const u = rng.next();
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThan(1);
      sumU += u;

      const g = rng.nextGaussian();
      expect(Number.isFinite(g)).toBe(true);
      sumG += g;
      sumG2 += g * g;
    }

    const meanU = sumU / N;
    const meanG = sumG / N;
    const stdG = Math.sqrt(sumG2 / N - meanG * meanG);
    expect(meanU).toBeGreaterThan(0.47);
    expect(meanU).toBeLessThan(0.53);
    expect(Math.abs(meanG)).toBeLessThan(0.06);
    expect(stdG).toBeGreaterThan(0.94);
    expect(stdG).toBeLessThan(1.06);
  });
});

describe('Mid360ReflectivityModel — vector math, Fresnel & NaN/edge safety', () => {
  it('computes cos(theta) accurately for Vec3Like and tuple inputs, double-sided, and malformed vectors', () => {
    // Ray along +X hitting normal -X -> 0 deg -> cosTheta = 1
    expect(computeCosIncidence([2, 0, 0], [-5, 0, 0])).toBeCloseTo(1, 10);
    expect(computeCosIncidence({ x: 1, y: 0, z: 0 }, { x: -0.5, y: Math.sqrt(3) / 2, z: 0 })).toBeCloseTo(0.5, 10);
    // Back-facing returns 0 unless doubleSided = true
    expect(computeCosIncidence([1, 0, 0], [1, 0, 0], false)).toBe(0);
    expect(computeCosIncidence([1, 0, 0], [1, 0, 0], true)).toBeCloseTo(1, 10);
    // Zero, NaN, Infinity, and extreme-magnitude vectors remain finite and safe
    expect(computeCosIncidence([0, 0, 0], [0, 0, 1])).toBe(0);
    expect(computeCosIncidence([NaN, 0, 0], [0, 0, 1])).toBe(0);
    expect(computeCosIncidence([Infinity, 0, 0], [0, 0, 1])).toBe(0);
    expect(computeCosIncidence([1e200, 0, 0], [-1e200, 0, 0])).toBeCloseTo(1, 10);
  });

  it('never leaks NaN on invalid cosTheta, range, attenuation, ior, or zero-vector inputs', () => {
    expect(computeSchlickFresnel(NaN, 1.52)).toBeCloseTo(1, 6);
    expect(computeSchlickFresnel(1, NaN)).toBeCloseTo(((1.52 - 1) / (1.52 + 1)) ** 2, 6);
    expect(computeSchlickFresnel(1, 0.5)).toBe(0);
    expect(computeBaseReflectivity905nm(RMUC_905NM_MATERIAL_PRESETS.concrete_wall, NaN)).toBe(0);
    expect(applyNearRangeSaturation(NaN, 0.4)).toEqual({ intensity: 0, saturated: false });
    expect(applyNearRangeSaturation(50, 0.4, { ...DEFAULT_MID360_SENSOR_CONFIG, nearSaturationRangeM: 0 })).toEqual({
      intensity: 50,
      saturated: false,
    });
    expect(computeSnrAndDropout(NaN, 1, 5)).toEqual({ snr: 0, snrRatio: 0, dropoutProbability: 1 });
    expect(computeIntensityNoiseSigma(NaN, 5)).toBe(DEFAULT_MID360_SENSOR_CONFIG.noiseSigmaMax);

    const nanCos = evaluateMid360Reflectivity({ material: 'concrete_wall', rangeM: 3, cosTheta: NaN });
    expect(nanCos.hit).toBe(false);
    expect(nanCos.dropped).toBe(true);
    expect(nanCos.intensity).toBe(0);

    const zeroVec = evaluateMid360Reflectivity({
      material: 'concrete_wall',
      rangeM: 3,
      rayDirection: [0, 0, 0],
      surfaceNormal: [0, 0, 1],
    });
    expect(zeroVec.hit).toBe(false);
    expect(zeroVec.dropped).toBe(true);

    expect(() =>
      evaluateMid360Reflectivity({ material: 'concrete_wall', rangeM: 3 }),
    ).toThrow(/cosTheta/);
    expect(() =>
      evaluateMid360Reflectivity({ material: 'unknown_material' as Rmuc905nmMaterialId, rangeM: 3, cosTheta: 1 }),
    ).toThrow(/Unknown 905 nm material preset/);
  });
});

describe('Mid360ReflectivityModel — 3-layer 905 nm optics & sensor non-idealities', () => {
  it('preserves diffuse Lambertian/Oren-Nayar ordering and monotonic incidence falloff within 0..150', () => {
    const ordered: Rmuc905nmMaterialId[] = [
      'marking_white',
      'painted_wood_light',
      'concrete_wall',
      'arena_pvc_floor',
      'carbon_matte',
    ];

    for (const deg of [0, 30, 60]) {
      const cosTheta = Math.cos((deg * Math.PI) / 180);
      const values = ordered.map((id) => computeBaseReflectivity905nm(RMUC_905NM_MATERIAL_PRESETS[id], cosTheta));
      for (let i = 0; i < values.length - 1; i++) {
        expect(values[i]).toBeGreaterThan(values[i + 1]);
      }
    }

    const anglesDeg = [0, 30, 60, 85];
    for (const id of ordered) {
      const mat = RMUC_905NM_MATERIAL_PRESETS[id];
      const curve = anglesDeg.map((deg) =>
        computeBaseReflectivity905nm(mat, Math.cos((deg * Math.PI) / 180)),
      );
      for (let i = 0; i < curve.length - 1; i++) {
        expect(curve[i]).toBeGreaterThan(curve[i + 1]);
      }
      expect(computeBaseReflectivity905nm(mat, 0)).toBe(0);
    }

    // All non-retro presets strictly bounded in 0..150 at nominal range (even with noise)
    const rng = createMid360Rng(42);
    for (const [id, mat] of Object.entries(RMUC_905NM_MATERIAL_PRESETS)) {
      if (mat.g_retro > 0 || mat.t_glass > 0) continue;
      for (const deg of [0, 15, 30, 60]) {
        const res = evaluateMid360Reflectivity(
          { material: id as Rmuc905nmMaterialId, rangeM: 4.0, cosTheta: Math.cos((deg * Math.PI) / 180) },
          { rng, disableDropout: true },
        );
        expect(res.hit).toBe(true);
        expect(res.intensity).toBeGreaterThanOrEqual(0);
        expect(res.intensity).toBeLessThanOrEqual(150);
      }
    }
  });

  it('produces sharp coaxial metallic specular glint on silver_cnc_brushed near normal incidence', () => {
    const cnc = RMUC_905NM_MATERIAL_PRESETS.silver_cnc_brushed;
    const i0 = computeBaseReflectivity905nm(cnc, Math.cos(0));
    const i15 = computeBaseReflectivity905nm(cnc, Math.cos((15 * Math.PI) / 180));
    const i30 = computeBaseReflectivity905nm(cnc, Math.cos((30 * Math.PI) / 180));
    const i60 = computeBaseReflectivity905nm(cnc, Math.cos((60 * Math.PI) / 180));

    expect(i0).toBeGreaterThan(140);
    expect(i0).toBeLessThanOrEqual(150);
    expect(i0 - i30).toBeGreaterThan(85);
    expect(i15).toBeGreaterThan(i30);
    expect(i30).toBeGreaterThan(i60);
    expect(i30).toBeGreaterThan(40);
    expect(i30).toBeLessThan(60);
  });

  it('maps retro_3m_tape strictly into Livox 151..255 band across wide incidence angles', () => {
    const retro = RMUC_905NM_MATERIAL_PRESETS.retro_3m_tape;
    const rng = createMid360Rng(905);

    for (const deg of [0, 15, 30, 45, 60]) {
      const cosTheta = Math.cos((deg * Math.PI) / 180);
      const base = computeBaseReflectivity905nm(retro, cosTheta);
      expect(base).toBeGreaterThanOrEqual(151);
      expect(base).toBeLessThanOrEqual(255);
      if (deg <= 45) {
        expect(base).toBeGreaterThan(220);
      }

      const evaluated = evaluateMid360Reflectivity(
        { material: 'retro_3m_tape', rangeM: 6.0, cosTheta },
        { rng },
      );
      expect(evaluated.hit).toBe(true);
      expect(evaluated.intensity).toBeGreaterThanOrEqual(151);
      expect(evaluated.intensity).toBeLessThanOrEqual(255);
    }
  });

  it('enforces blind zone, max range, near-range saturation, long-range SNR dropout, and noise scaling', () => {
    // Blind zone (< 0.1 m) and beyond maxRange (> 70 m) always drop even with disableDropout: true
    for (const badRange of [0.05, 75.0, -1, Infinity]) {
      const res = evaluateMid360Reflectivity(
        { material: 'marking_white', rangeM: badRange, cosTheta: 1 },
        { disableDropout: true },
      );
      expect(res.hit).toBe(false);
      expect(res.dropped).toBe(true);
      expect(res.intensity).toBe(0);
    }

    // Near-range saturation (R < 0.8 m) lifts intensity and flags moderate intensity noise confidence
    const nominal = evaluateMid360Reflectivity(
      { material: 'concrete_wall', rangeM: 3.0, cosTheta: 1 },
      { disableNoise: true },
    );
    const near = evaluateMid360Reflectivity(
      { material: 'concrete_wall', rangeM: 0.3, cosTheta: 1 },
      { disableNoise: true },
    );
    expect(nominal.saturated).toBe(false);
    expect(near.saturated).toBe(true);
    expect(near.intensity).toBeGreaterThan(nominal.intensity);
    expect(decodeMid360PointTag(near.tag).intensityConfidence).toBe(MID360_TAG_CONFIDENCE.MODERATE_NOISE);

    // Long-range dark grazing SNR dropout vs bright normal target
    const darkGrazingSnr = computeSnrAndDropout(
      computeBaseReflectivity905nm(RMUC_905NM_MATERIAL_PRESETS.carbon_matte, 0.2),
      0.2,
      40.0,
    );
    expect(darkGrazingSnr.dropoutProbability).toBeGreaterThan(0.9);

    const rng = createMid360Rng(777);
    let droppedCount = 0;
    const trials = 200;
    for (let i = 0; i < trials; i++) {
      const r = evaluateMid360Reflectivity(
        { material: 'carbon_matte', rangeM: 40.0, cosTheta: 0.2 },
        { rng },
      );
      if (r.dropped) droppedCount++;
    }
    expect(droppedCount / trials).toBeGreaterThan(0.85);

    // Noise sigma scales upward with range and lower target intensity within [min, max]
    const sigmaCloseBright = computeIntensityNoiseSigma(135, 1.5);
    const sigmaFarBright = computeIntensityNoiseSigma(135, 30.0);
    const sigmaCloseDark = computeIntensityNoiseSigma(20, 1.5);
    expect(sigmaCloseBright).toBeGreaterThanOrEqual(DEFAULT_MID360_SENSOR_CONFIG.noiseSigmaMin);
    expect(sigmaFarBright).toBeGreaterThan(sigmaCloseBright);
    expect(sigmaCloseDark).toBeGreaterThan(sigmaCloseBright);
    expect(computeIntensityNoiseSigma(0, 60)).toBeLessThanOrEqual(DEFAULT_MID360_SENSOR_CONFIG.noiseSigmaMax);
  });
});

describe('Mid360ReflectivityModel — transparent acrylic Fresnel & layered dual-return ray', () => {
  it('increases Schlick Fresnel reflection toward grazing and strictly conserves two-way energy', () => {
    const angles = [0, 30, 60, 75, 85, 89];
    const fresnels = angles.map((deg) => computeSchlickFresnel(Math.cos((deg * Math.PI) / 180), 1.52));
    for (let i = 0; i < fresnels.length - 1; i++) {
      expect(fresnels[i + 1]).toBeGreaterThan(fresnels[i]);
    }
    expect(fresnels[0]).toBeCloseTo(0.04258, 4);
    expect(fresnels[fresnels.length - 1]).toBeGreaterThan(0.9);

    const rng = createMid360Rng(101);
    for (const deg of angles) {
      const res = evaluateMid360Reflectivity(
        { material: 'acrylic_fence', rangeM: 3.0, cosTheta: Math.cos((deg * Math.PI) / 180) },
        { rng, sensorConfig: { returnMode: 'dual' }, disableNoise: true },
      );
      const R = res.fresnelReflectance ?? 0;
      const T1way = Math.sqrt(res.transmissionAttenuation);
      // Energy conservation: R + T_1way <= 1 (remainder is absorption)
      expect(R + T1way).toBeLessThanOrEqual(1 + 1e-12);
      expect(res.transmissionAttenuation).toBeGreaterThanOrEqual(0);
      expect(res.transmissionAttenuation).toBeLessThanOrEqual(1);
    }
  });

  it('produces dual returns (front Fresnel echo + attenuated backing) in dual mode vs at most 1 return in single mode', () => {
    const unoccludedWall = evaluateMid360Reflectivity(
      { material: 'concrete_wall', rangeM: 6.0, cosTheta: 1.0 },
      { disableNoise: true },
    );
    const unoccludedRetro = evaluateMid360Reflectivity(
      { material: 'retro_3m_tape', rangeM: 6.0, cosTheta: 1.0 },
      { disableNoise: true },
    );

    const dualRng = createMid360Rng(2027);
    let dualBothCount = 0;
    let dualTransmitOnlyCount = 0;

    for (let i = 0; i < 60; i++) {
      const ray = evaluateMid360LayeredRay(
        [
          { surfaceId: 'fence', material: 'acrylic_fence', rangeM: 3.0, cosTheta: 1.0 },
          { surfaceId: 'wall', material: 'concrete_wall', rangeM: 6.0, cosTheta: 1.0 },
        ],
        { rng: dualRng, sensorConfig: { returnMode: 'dual' }, disableNoise: true },
      );

      expect(ray.transmittedThroughTransparent).toBe(true);
      expect(ray.dropped).toBe(false);

      if (ray.returns.length === 2) {
        dualBothCount++;
        const [front, back] = ray.returns;
        expect(front.surfaceId).toBe('fence');
        expect(front.returnIndex).toBe(MID360_TAG_RETURN.FIRST);
        expect(decodeMid360PointTag(front.tag).returnIndex).toBe(0);
        expect(front.intensity).toBeGreaterThanOrEqual(10);
        expect(front.intensity).toBeLessThanOrEqual(35);

        expect(back.surfaceId).toBe('wall');
        expect(back.returnIndex).toBe(MID360_TAG_RETURN.SECOND);
        expect(decodeMid360PointTag(back.tag).returnIndex).toBe(1);
        expect(back.intensity).toBeLessThan(unoccludedWall.intensity);
        expect(back.intensity).toBeGreaterThan(0);
      } else {
        dualTransmitOnlyCount++;
        expect(ray.returns.length).toBe(1);
        expect(ray.returns[0].surfaceId).toBe('wall');
        expect(ray.returns[0].returnIndex).toBe(MID360_TAG_RETURN.FIRST);
        expect(ray.returns[0].intensity).toBeLessThan(unoccludedWall.intensity);
      }
    }

    expect(dualBothCount).toBeGreaterThan(10);
    expect(dualTransmitOnlyCount).toBeGreaterThan(10);

    // Dual return with retro_3m_tape behind acrylic_fence attenuates retro return cleanly
    const retroDual = evaluateMid360LayeredRay(
      [
        { surfaceId: 'fence', material: 'acrylic_fence', rangeM: 3.0, cosTheta: 1.0 },
        { surfaceId: 'beacon', material: 'retro_3m_tape', rangeM: 6.0, cosTheta: 1.0 },
      ],
      { rng: createMid360Rng(99), sensorConfig: { returnMode: 'dual' }, disableNoise: true },
    );
    const beaconReturn = retroDual.returns.find((r) => r.surfaceId === 'beacon');
    expect(beaconReturn).toBeDefined();
    expect(beaconReturn!.intensity).toBeLessThan(unoccludedRetro.intensity);
    expect(beaconReturn!.intensity).toBeGreaterThanOrEqual(151);

    // Single mode NEVER produces more than 1 return
    const singleRng = createMid360Rng(2027);
    let singleFrontCount = 0;
    let singleBackCount = 0;
    for (let i = 0; i < 60; i++) {
      const ray = evaluateMid360LayeredRay(
        [
          { surfaceId: 'fence', material: 'acrylic_fence', rangeM: 3.0, cosTheta: 1.0 },
          { surfaceId: 'wall', material: 'concrete_wall', rangeM: 6.0, cosTheta: 1.0 },
        ],
        { rng: singleRng, sensorConfig: { returnMode: 'single' }, disableNoise: true },
      );
      expect(ray.returns.length).toBe(1);
      expect(ray.returns[0].returnIndex).toBe(0);
      if (ray.returns[0].surfaceId === 'fence') {
        singleFrontCount++;
        expect(ray.transmittedThroughTransparent).toBe(false);
      } else {
        singleBackCount++;
        expect(ray.transmittedThroughTransparent).toBe(true);
      }
    }
    expect(singleFrontCount).toBeGreaterThan(10);
    expect(singleBackCount).toBeGreaterThan(10);
  });

  it('prevents opaque occlusion bypass inside dualReturnMinSeparationM and drops extreme-range weak glass echoes', () => {
    // Find a seed where fence produces return #0, then verify an opaque wall 0.1 m behind it
    // blocks a second wall at 5.0 m instead of letting the ray pass through solid concrete.
    let verifiedOcclusion = false;
    for (let seed = 1; seed <= 30; seed++) {
      const ray = evaluateMid360LayeredRay(
        [
          { surfaceId: 'fence', material: 'acrylic_fence', rangeM: 2.0, cosTheta: 1.0 },
          { surfaceId: 'near_opaque_wall', material: 'concrete_wall', rangeM: 2.1, cosTheta: 1.0 },
          { surfaceId: 'far_hidden_wall', material: 'marking_white', rangeM: 5.0, cosTheta: 1.0 },
        ],
        { rng: createMid360Rng(seed), sensorConfig: { returnMode: 'dual', dualReturnMinSeparationM: 0.3 }, disableNoise: true },
      );
      if (ray.returns[0]?.surfaceId === 'fence') {
        verifiedOcclusion = true;
        expect(ray.returns.length).toBe(1);
        expect(ray.returns.some((r) => r.surfaceId === 'far_hidden_wall')).toBe(false);
        break;
      }
    }
    expect(verifiedOcclusion).toBe(true);

    // Weak glass reflection at 65 m oblique angle should drop by SNR and transmit rather than emit phantom hit
    const farGlass = evaluateMid360Reflectivity(
      { material: 'acrylic_fence', rangeM: 65.0, cosTheta: 0.4 },
      { rng: createMid360Rng(3), sensorConfig: { returnMode: 'dual' } },
    );
    expect(farGlass.dropoutProbability).toBeGreaterThan(0.95);
    expect(farGlass.hit).toBe(false);
    expect(farGlass.transmitted).toBe(true);
  });
});

describe('Mid360CalibrationUtils — validation, override merging & real-scan parameter fitting', () => {
  it('validates valid Nir905MaterialParams and rejects out-of-range, NaN, missing, or non-object inputs', () => {
    const valid = validateNir905Params({
      rho_d: 0.45,
      k_s: 12,
      sigma_s: 0.08,
      alpha: 0.8,
      g_retro: 0,
      t_glass: 0,
      ior: 1.49,
    });
    expect(valid.ior).toBe(1.49);

    expect(() => validateNir905Params(null as unknown as Partial<Nir905MaterialParams>)).toThrow(/expected object/);
    expect(() => validateNir905Params({ ...valid, rho_d: -0.01 })).toThrow(/rho_d/);
    expect(() => validateNir905Params({ ...valid, rho_d: 1.01 })).toThrow(/rho_d/);
    expect(() => validateNir905Params({ ...valid, k_s: 256 })).toThrow(/k_s/);
    expect(() => validateNir905Params({ ...valid, sigma_s: 0.001 })).toThrow(/sigma_s/);
    expect(() => validateNir905Params({ ...valid, alpha: 0.05 })).toThrow(/alpha/);
    expect(() => validateNir905Params({ ...valid, g_retro: NaN })).toThrow(/g_retro/);
    expect(() => validateNir905Params({ ...valid, t_glass: Infinity })).toThrow(/t_glass/);
    expect(() => validateNir905Params({ ...valid, ior: 0.9 })).toThrow(/ior/);
    expect(() => validateNir905Params({ rho_d: 0.5 })).toThrow(/k_s/);
  });

  it('merges presets and materials overrides cleanly without mutating frozen defaults', () => {
    const originalConcreteRho = RMUC_905NM_MATERIAL_PRESETS.concrete_wall.rho_d;
    const originalConcreteAlpha = RMUC_905NM_MATERIAL_PRESETS.concrete_wall.alpha;

    const merged = mergeCalibrationOverrides({
      venueProfile: 'test_venue',
      presets: {
        concrete_wall: { rho_d: 0.42, alpha: 0.72 },
        custom_turf: { rho_d: 0.28, alpha: 0.9 },
      },
      materials: {
        concrete_wall: { rho_d: 0.48 },
      },
    });

    // materials layers on top of presets without dropping presets.concrete_wall.alpha
    expect(merged.concrete_wall.rho_d).toBe(0.48);
    expect(merged.concrete_wall.alpha).toBe(0.72);
    expect(merged.custom_turf.rho_d).toBe(0.28);
    expect(merged.custom_turf.alpha).toBe(0.9);
    // Frozen defaults remain untouched
    expect(RMUC_905NM_MATERIAL_PRESETS.concrete_wall.rho_d).toBe(originalConcreteRho);
    expect(RMUC_905NM_MATERIAL_PRESETS.concrete_wall.alpha).toBe(originalConcreteAlpha);
    expect((RMUC_905NM_MATERIAL_PRESETS as Record<string, unknown>).custom_turf).toBeUndefined();
  });

  it('recovers synthetic diffuse, coaxial metallic specular, retro-reflective, saturated, and transparent ground truths', () => {
    const sampleAngles = (mat: Nir905MaterialParams, anglesDeg: number[], rangeM = 3.5) =>
      anglesDeg.map((incidenceAngleDeg) => ({
        incidenceAngleDeg,
        meanIntensity: computeBaseReflectivity905nm(mat, Math.cos((incidenceAngleDeg * Math.PI) / 180)),
        rangeM,
        sampleCount: 1000,
      }));

    // 1. Pure diffuse recovery (concrete_wall across 0/30/60 deg)
    const diffuseTruth = RMUC_905NM_MATERIAL_PRESETS.concrete_wall;
    const diffuseFit = fitMaterialFromRealScans(sampleAngles(diffuseTruth, [0, 30, 60]));
    expect(diffuseFit.mode).toBe('diffuse');
    expect(diffuseFit.rmse).toBeLessThan(0.15);
    expect(diffuseFit.params.k_s).toBe(0);
    expect(diffuseFit.params.rho_d).toBeCloseTo(diffuseTruth.rho_d, 2);
    expect(diffuseFit.params.alpha).toBeCloseTo(diffuseTruth.alpha, 2);

    // 2. Coaxial metallic specular glint recovery (silver_cnc_brushed across 0/15/30/60 deg)
    const metalTruth = RMUC_905NM_MATERIAL_PRESETS.silver_cnc_brushed;
    const metalFit = fitMaterialFromRealScans(sampleAngles(metalTruth, [0, 15, 30, 60]));
    expect(metalFit.mode).toBe('specular');
    expect(metalFit.rmse).toBeLessThan(0.25);
    expect(metalFit.params.rho_d).toBeCloseTo(metalTruth.rho_d, 2);
    expect(metalFit.params.k_s).toBeCloseTo(metalTruth.k_s, 0);
    expect(metalFit.params.sigma_s).toBeCloseTo(metalTruth.sigma_s, 2);
    expect(metalFit.params.alpha).toBeCloseTo(metalTruth.alpha, 2);

    // 3. Retro-reflective recovery (retro_3m_tape across 0/30/60 deg)
    const retroTruth = RMUC_905NM_MATERIAL_PRESETS.retro_3m_tape;
    const retroFit = fitMaterialFromRealScans(sampleAngles(retroTruth, [0, 30, 60]));
    expect(retroFit.mode).toBe('retro');
    expect(retroFit.rmse).toBeLessThan(0.05);
    expect(retroFit.params.g_retro).toBeCloseTo(retroTruth.g_retro, 3);

    // 4. Near-range saturated diffuse scan compensation (R = 0.35 m -> must invert saturation, not misclassify as retro)
    const brightTruth = RMUC_905NM_MATERIAL_PRESETS.marking_white;
    const nearSamples = [0, 15, 30, 60].map((deg) => {
      const base = computeBaseReflectivity905nm(brightTruth, Math.cos((deg * Math.PI) / 180));
      const sat = applyNearRangeSaturation(base, 0.35);
      return { incidenceAngleDeg: deg, meanIntensity: sat.intensity, rangeM: 0.35, sampleCount: 800 };
    });
    expect(nearSamples[0].meanIntensity).toBeGreaterThan(150); // saturated above 150 raw!
    const nearFit = fitMaterialFromRealScans(nearSamples);
    expect(nearFit.mode).not.toBe('retro');
    expect(nearFit.params.g_retro).toBe(0);
    expect(nearFit.rmse).toBeLessThan(0.5);

    // 5. Transparent acrylic barrier detection
    const glassFit = fitMaterialFromRealScans([
      { incidenceAngleDeg: 0, meanIntensity: 24, transmissionRate: 0.85, sampleCount: 500 },
      { incidenceAngleDeg: 30, meanIntensity: 15, transmissionRate: 0.91, sampleCount: 500 },
    ]);
    expect(glassFit.mode).toBe('transparent');
    expect(glassFit.params.t_glass).toBeCloseTo(0.88, 2);

    // 6. Error handling on empty or non-finite samples
    expect(() => fitMaterialFromRealScans([])).toThrow(/at least 1/);
    expect(() =>
      fitMaterialFromRealScans([{ incidenceAngleDeg: NaN, meanIntensity: 50 }]),
    ).toThrow(/must be finite/);
  });
});

describe('Mid360ReflectivityModel — stateful class API', () => {
  it('supports deterministic seed reset, preset resolution, live calibration overrides, and single/layered evaluation', () => {
    const model = new Mid360ReflectivityModel({
      seed: 12345,
      sensorConfig: { returnMode: 'dual' },
      calibrationOverrides: {
        presets: {
          custom_rubber: { rho_d: 0.22, k_s: 3, sigma_s: 0.1, alpha: 0.85, g_retro: 0, t_glass: 0 },
        },
      },
    });

    expect(model.getSensorConfig().returnMode).toBe('dual');
    expect(model.getPreset('custom_rubber')?.rho_d).toBe(0.22);
    expect(Object.keys(model.listPresets())).toContain('custom_rubber');

    const run1 = [
      model.evaluate({ material: 'custom_rubber', rangeM: 3.0, cosTheta: 0.9 }),
      model.evaluateLayered([
        { surfaceId: 'fence', material: 'acrylic_fence', rangeM: 2.5, rayDirection: [1, 0, 0], surfaceNormal: [-1, 0, 0] },
        { surfaceId: 'wall', material: 'concrete_wall', rangeM: 5.5, rayDirection: [1, 0, 0], surfaceNormal: [-1, 0, 0] },
      ]),
    ];

    model.resetSeed(12345);
    const run2 = [
      model.evaluate({ material: 'custom_rubber', rangeM: 3.0, cosTheta: 0.9 }),
      model.evaluateLayered([
        { surfaceId: 'fence', material: 'acrylic_fence', rangeM: 2.5, rayDirection: [1, 0, 0], surfaceNormal: [-1, 0, 0] },
        { surfaceId: 'wall', material: 'concrete_wall', rangeM: 5.5, rayDirection: [1, 0, 0], surfaceNormal: [-1, 0, 0] },
      ]),
    ];
    expect(run1).toEqual(run2);

    // Live override updates preset immediately without mutating sensorConfig on per-call override
    model.applyCalibrationOverrides({ presets: { concrete_wall: { rho_d: 0.7 } } });
    expect(model.getPreset('concrete_wall')?.rho_d).toBe(0.7);
    const boosted = model.evaluate(
      { material: 'concrete_wall', rangeM: 4.0, cosTheta: 1.0 },
      { disableNoise: true, sensorConfig: { returnMode: 'single' } },
    );
    expect(boosted.intensity).toBe(105);
    expect(model.getSensorConfig().returnMode).toBe('dual');
  });
});
