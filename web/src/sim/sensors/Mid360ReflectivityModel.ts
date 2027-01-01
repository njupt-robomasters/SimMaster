/**
 * Livox MID-360 905 nm Physical Reflectivity Forward Model.
 *
 * Implements the 3-layer 905 nm near-infrared optical model aligned with official
 * Livox MID-360 SDK2 point semantics:
 *  - uint8 reflectivity 0..150  : Lambertian / Oren-Nayar diffuse + coaxial specular glint.
 *  - uint8 reflectivity 151..255: Retro-reflective targets (3M tape, beacons, markers).
 *  - Official MID-360 uint8 `tag` bitfields (multi-return index + spatial/intensity confidence).
 *  - Deterministic seedable PRNG for near-range saturation, low-SNR dropout, Gaussian noise,
 *    and transparent acrylic Fresnel multi-return echoes.
 *
 * Pure, decoupled simulation module (zero DOM/UI/render/network dependencies).
 * Calibration validation, override merging, and real-scan fitting live in
 * `./Mid360CalibrationUtils` and are re-exported 100% from this module.
 */

import { mergeCalibrationOverrides, type Nir905CalibrationOverrideDoc } from './Mid360CalibrationUtils';
import {
  applyNearRangeSaturation, clamp, computeBaseReflectivity905nm, computeCosIncidence,
  computeIntensityNoiseSigma, computeSchlickFresnel, computeSnrAndDropout, DEFAULT_MID360_SENSOR_CONFIG,
  glassResponse, resolveMaterial, RMUC_905NM_MATERIAL_PRESETS, twoWayThroughput,
  type Mid360SensorConfig, type Nir905MaterialParams, type Rmuc905nmMaterialId, type Vec3Input,
} from './mid360/optics';

export {
  applyNearRangeSaturation, computeBaseReflectivity905nm, computeCosIncidence,
  computeIntensityNoiseSigma, computeSchlickFresnel, computeSnrAndDropout,
  DEFAULT_MID360_SENSOR_CONFIG, RMUC_905NM_MATERIAL_PRESETS,
  type Mid360ReturnMode, type Mid360SensorConfig, type Nir905MaterialParams,
  type Rmuc905nmMaterialId, type Vec3Input, type Vec3Like,
} from './mid360/optics';

export {
  validateNir905Params,
  mergeCalibrationOverrides,
  fitMaterialFromRealScans,
  type Nir905CalibrationOverrideDoc,
  type Nir905ScanSample,
  type Nir905FitOptions,
  type Nir905FitResult,
} from './Mid360CalibrationUtils';

export type Mid360ReturnIndex = 0 | 1 | 2 | 3;
export type Mid360ConfidenceLevel = 0 | 1 | 2;

/**
 * Official Livox MID-360 SDK2 point `tag` byte bitfields:
 * - Bits 7..6: Reserved (0)
 * - Bits 5..4: Return sequence (0..3)
 * - Bits 3..2: Spatial position confidence (0 = normal, 1 = moderate, 2 = high noise)
 * - Bits 1..0: Intensity confidence (0 = normal, 1 = moderate, 2 = high noise)
 */
export const MID360_TAG_RETURN = Object.freeze({
  FIRST: 0 as Mid360ReturnIndex, SECOND: 1 as Mid360ReturnIndex,
  THIRD: 2 as Mid360ReturnIndex, FOURTH: 3 as Mid360ReturnIndex,
});

export const MID360_TAG_CONFIDENCE = Object.freeze({
  NORMAL: 0 as Mid360ConfidenceLevel, MODERATE_NOISE: 1 as Mid360ConfidenceLevel, HIGH_NOISE: 2 as Mid360ConfidenceLevel,
});

export interface Mid360DecodedTag {
  reserved: number; returnIndex: Mid360ReturnIndex; spatialConfidence: number; intensityConfidence: number;
}

export function encodeMid360PointTag(fields: {
  returnIndex?: Mid360ReturnIndex;
  spatialConfidence?: Mid360ConfidenceLevel;
  intensityConfidence?: Mid360ConfidenceLevel;
}): number {
  const ret = (fields.returnIndex ?? 0) & 0x03;
  const spatial = (fields.spatialConfidence ?? 0) & 0x03;
  const intensity = (fields.intensityConfidence ?? 0) & 0x03;
  return ((ret << 4) | (spatial << 2) | intensity) & 0x3f;
}

export function decodeMid360PointTag(tag: number): Mid360DecodedTag {
  const byte = tag & 0xff;
  return {
    reserved: (byte >> 6) & 0x03,
    returnIndex: ((byte >> 4) & 0x03) as Mid360ReturnIndex,
    spatialConfidence: (byte >> 2) & 0x03,
    intensityConfidence: byte & 0x03,
  };
}

/** Deterministic PRNG interface for reproducible sensor noise, dropout, and Fresnel draws. */
export interface Mid360Rng {
  next(): number;         // Uniform float in [0, 1)
  nextGaussian(): number; // Standard normal N(0, 1) via Box-Muller transform
}

/** Create a fast, deterministic Mulberry32 + Box-Muller PRNG. */
export function createMid360Rng(seed: number): Mid360Rng {
  let state = (seed >>> 0) || 0x9e3779b9;
  let spareGaussian: number | null = null;

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const nextGaussian = (): number => {
    if (spareGaussian !== null) {
      const value = spareGaussian;
      spareGaussian = null;
      return value;
    }
    const u1 = Math.max(1e-12, next());
    const u2 = next();
    const radius = Math.sqrt(-2.0 * Math.log(u1));
    const theta = 2.0 * Math.PI * u2;
    spareGaussian = radius * Math.sin(theta);
    return radius * Math.cos(theta);
  };

  return { next, nextGaussian };
}

export interface Mid360SurfaceHitInput {
  material: Readonly<Nir905MaterialParams> | Rmuc905nmMaterialId | (string & {});
  rangeM: number;               // Distance from sensor to surface (m)
  cosTheta?: number;            // Precomputed cos(theta) in [0, 1]
  rayDirection?: Vec3Input;     // Incoming ray direction (sensor -> surface) if cosTheta omitted
  surfaceNormal?: Vec3Input;    // Outward surface normal if cosTheta omitted
  doubleSided?: boolean;        // Treat thin surface as double-sided, default false
  attenuationFactor?: number;   // Optical throughput (0..1) from prior transparent layers, default 1
  returnIndex?: Mid360ReturnIndex;
}

export interface Mid360EvaluateOptions {
  rng?: Mid360Rng;
  sensorConfig?: Partial<Mid360SensorConfig>;
  presets?: Readonly<Record<string, Readonly<Nir905MaterialParams>>>;
  disableNoise?: boolean;   // Disable Gaussian intensity noise for deterministic mean checks
  disableDropout?: boolean; // Disable stochastic SNR dropout (hard range limits still drop)
}

export interface Mid360ReflectivityResult {
  hit: boolean;
  intensity: number;               // Official Livox MID-360 uint8 reflectivity (0..255)
  dropped: boolean;
  transmitted: boolean;
  continueRay: boolean;
  transmissionAttenuation: number; // Two-way throughput (0..1) behind a transparent layer
  tag: number;                     // Official Livox MID-360 uint8 tag byte
  returnIndex: Mid360ReturnIndex;
  saturated: boolean;
  snr: number;
  dropoutProbability: number;
  noiseSigma: number;
  rawIntensity: number;
  fresnelReflectance?: number;
}

function resolveCosTheta(input: Mid360SurfaceHitInput): number {
  if (typeof input.cosTheta === 'number') {
    return Number.isFinite(input.cosTheta) ? clamp(input.cosTheta, 0, 1) : 0;
  }
  if (input.rayDirection && input.surfaceNormal) {
    return computeCosIncidence(input.rayDirection, input.surfaceNormal, input.doubleSided ?? false);
  }
  throw new Error('Mid360SurfaceHitInput requires either `cosTheta` or (`rayDirection` + `surfaceNormal`).');
}

function makeResult(
  fields: Partial<Mid360ReflectivityResult> &
    Pick<Mid360ReflectivityResult, 'returnIndex' | 'tag' | 'snr' | 'dropoutProbability' | 'noiseSigma'>,
): Mid360ReflectivityResult {
  return {
    hit: false,
    intensity: 0,
    dropped: false,
    transmitted: false,
    continueRay: false,
    transmissionAttenuation: 0,
    saturated: false,
    rawIntensity: 0,
    ...fields,
  };
}

function createDroppedResult(
  returnIndex: Mid360ReturnIndex,
  snr: number,
  dropoutProbability: number,
  noiseSigma: number,
  rawIntensity: number,
): Mid360ReflectivityResult {
  const tag = encodeMid360PointTag({
    returnIndex,
    spatialConfidence: MID360_TAG_CONFIDENCE.HIGH_NOISE,
    intensityConfidence: MID360_TAG_CONFIDENCE.HIGH_NOISE,
  });
  return makeResult({ dropped: true, tag, returnIndex, snr, dropoutProbability, noiseSigma, rawIntensity });
}

function resolveConfig(sensorConfig?: Partial<Mid360SensorConfig>): Mid360SensorConfig {
  return sensorConfig ? { ...DEFAULT_MID360_SENSOR_CONFIG, ...sensorConfig } : DEFAULT_MID360_SENSOR_CONFIG;
}

/** Evaluate a single ray-surface intersection through the Livox MID-360 905 nm physical model. */
export function evaluateMid360Reflectivity(
  input: Mid360SurfaceHitInput,
  options: Mid360EvaluateOptions = {},
): Mid360ReflectivityResult {
  const config = resolveConfig(options.sensorConfig);
  const rng = options.rng ?? createMid360Rng(0x360905);
  const material = resolveMaterial(input.material, options.presets);
  const cosTheta = resolveCosTheta(input);
  const rangeM = input.rangeM;
  const returnIndex: Mid360ReturnIndex = input.returnIndex ?? 0;
  const attenuation = Number.isFinite(input.attenuationFactor ?? 1.0)
    ? clamp(input.attenuationFactor ?? 1.0, 0, 1)
    : 0;

  if (!Number.isFinite(rangeM) || rangeM < config.minRangeM || rangeM > config.maxRangeM || cosTheta <= 0) {
    return createDroppedResult(returnIndex, 0, 1, config.noiseSigmaMax, 0);
  }

  // Transparent polycarbonate / acrylic fence Fresnel interaction (`t_glass > 0`)
  if (Number.isFinite(material.t_glass) && material.t_glass > 0) {
    const { echoProb, twoWayTransmission, rawGlass, fresnel } = glassResponse(material, cosTheta, attenuation);
    const noiseSigma = computeIntensityNoiseSigma(rawGlass, rangeM, config);
    const snrInfo = computeSnrAndDropout(rawGlass, cosTheta, rangeM, config, 1.0);

    const draw = rng.next();
    const echoDroppedBySnr =
      !options.disableDropout &&
      snrInfo.dropoutProbability > 0 &&
      (snrInfo.dropoutProbability >= 1 || rng.next() < snrInfo.dropoutProbability);

    if (draw >= echoProb || echoDroppedBySnr) {
      return makeResult({
        transmitted: true,
        continueRay: twoWayTransmission > 1e-4,
        transmissionAttenuation: twoWayTransmission,
        tag: encodeMid360PointTag({ returnIndex }),
        returnIndex,
        snr: snrInfo.snr,
        dropoutProbability: snrInfo.dropoutProbability,
        noiseSigma,
        fresnelReflectance: fresnel,
      });
    }

    const sat = applyNearRangeSaturation(rawGlass, rangeM, config);
    const noisy = options.disableNoise ? sat.intensity : sat.intensity + rng.nextGaussian() * (noiseSigma * 0.5);
    const finalIntensity = Math.round(clamp(noisy, Math.max(1, Math.min(10, rawGlass)), sat.saturated ? 55 : 35));
    const spatialConfidence =
      cosTheta < 0.35 ? MID360_TAG_CONFIDENCE.HIGH_NOISE : MID360_TAG_CONFIDENCE.MODERATE_NOISE;

    return makeResult({
      hit: true,
      intensity: finalIntensity,
      continueRay: config.returnMode === 'dual' && twoWayTransmission > 1e-4,
      transmissionAttenuation: twoWayTransmission,
      tag: encodeMid360PointTag({ returnIndex, spatialConfidence, intensityConfidence: MID360_TAG_CONFIDENCE.MODERATE_NOISE }),
      returnIndex,
      saturated: sat.saturated,
      snr: snrInfo.snr,
      dropoutProbability: snrInfo.dropoutProbability,
      noiseSigma,
      rawIntensity: sat.intensity,
      fresnelReflectance: fresnel,
    });
  }

  // Opaque diffuse / specular / retro-reflective surface
  const baseIntensity = computeBaseReflectivity905nm(material, cosTheta) * attenuation;
  const snrInfo = computeSnrAndDropout(baseIntensity, cosTheta, rangeM, config, 1.0);
  const noiseSigma = computeIntensityNoiseSigma(baseIntensity, rangeM, config);

  if (!options.disableDropout && snrInfo.dropoutProbability > 0 && rng.next() < snrInfo.dropoutProbability) {
    return createDroppedResult(returnIndex, snrInfo.snr, snrInfo.dropoutProbability, noiseSigma, baseIntensity);
  }

  const sat = applyNearRangeSaturation(baseIntensity, rangeM, config);
  const noisy = options.disableNoise ? sat.intensity : sat.intensity + rng.nextGaussian() * noiseSigma;
  const maxAllowed = material.g_retro > 0 || sat.saturated ? 255 : 150;
  const finalIntensity = Math.round(clamp(noisy, baseIntensity > 0 ? 1 : 0, maxAllowed));
  const spatialConfidence: Mid360ConfidenceLevel =
    snrInfo.snrRatio < 1.5 || cosTheta < 0.2 ? MID360_TAG_CONFIDENCE.MODERATE_NOISE : MID360_TAG_CONFIDENCE.NORMAL;
  const intensityConfidence: Mid360ConfidenceLevel =
    sat.saturated || snrInfo.snrRatio < 1.5 ? MID360_TAG_CONFIDENCE.MODERATE_NOISE : MID360_TAG_CONFIDENCE.NORMAL;

  return makeResult({
    hit: true,
    intensity: finalIntensity,
    tag: encodeMid360PointTag({ returnIndex, spatialConfidence, intensityConfidence }),
    returnIndex,
    saturated: sat.saturated,
    snr: snrInfo.snr,
    dropoutProbability: snrInfo.dropoutProbability,
    noiseSigma,
    rawIntensity: sat.intensity,
  });
}

export interface Mid360LayeredHit extends Omit<Mid360SurfaceHitInput, 'attenuationFactor' | 'returnIndex'> { surfaceId?: string; }
export interface Mid360LayeredReturn extends Mid360ReflectivityResult { surfaceId?: string; rangeM: number; }
export interface Mid360LayeredRayResult {
  returns: Mid360LayeredReturn[];
  transmittedThroughTransparent: boolean;
  dropped: boolean;
}

/**
 * Trace an ordered front-to-back list of ray intersections (e.g. acrylic fence -> concrete wall),
 * handling Fresnel transmission, two-way optical attenuation, and single/dual-return tag encoding.
 */
export function evaluateMid360LayeredRay(
  hits: ReadonlyArray<Mid360LayeredHit>,
  options: Mid360EvaluateOptions = {},
): Mid360LayeredRayResult {
  const config = resolveConfig(options.sensorConfig);
  const layerOptions: Mid360EvaluateOptions = { ...options, rng: options.rng ?? createMid360Rng(0x360905) };
  const maxReturns = config.returnMode === 'dual' ? 2 : 1;
  const returns: Mid360LayeredReturn[] = [];
  let attenuation = 1.0;
  let transmittedThroughTransparent = false;
  let anyDropped = false;
  let lastReturnRangeM = -Infinity;

  for (const layer of hits) {
    if (returns.length >= maxReturns) break;

    if (returns.length > 0 && layer.rangeM - lastReturnRangeM < config.dualReturnMinSeparationM) {
      const mat = resolveMaterial(layer.material, options.presets);
      if (!(Number.isFinite(mat.t_glass) && mat.t_glass > 0)) break;
      const fresnel = computeSchlickFresnel(resolveCosTheta(layer), mat.ior ?? 1.52);
      attenuation *= twoWayThroughput(clamp(mat.t_glass, 0, 1), fresnel);
      transmittedThroughTransparent = true;
      continue;
    }

    const result = evaluateMid360Reflectivity(
      { ...layer, attenuationFactor: attenuation, returnIndex: returns.length as Mid360ReturnIndex },
      layerOptions,
    );

    if (result.hit) {
      returns.push({ ...result, surfaceId: layer.surfaceId, rangeM: layer.rangeM });
      lastReturnRangeM = layer.rangeM;
    } else if (result.dropped) {
      anyDropped = true;
    }

    if (result.transmitted) transmittedThroughTransparent = true;
    if (result.continueRay && result.transmissionAttenuation > 0) {
      transmittedThroughTransparent = true;
      attenuation *= result.transmissionAttenuation;
      continue;
    }
    break;
  }

  return { returns, transmittedThroughTransparent, dropped: returns.length === 0 && anyDropped };
}

type Mid360ModelCallOverrides = Omit<Mid360EvaluateOptions, 'rng' | 'presets' | 'sensorConfig'> & {
  sensorConfig?: Partial<Mid360SensorConfig>;
};

/** Stateful wrapper combining deterministic RNG, calibration presets, and sensor config. */
export class Mid360ReflectivityModel {
  private presets: Record<string, Nir905MaterialParams>;
  private sensorConfig: Mid360SensorConfig;
  private rng: Mid360Rng;

  constructor(options: {
    seed?: number;
    sensorConfig?: Partial<Mid360SensorConfig>;
    calibrationOverrides?: Nir905CalibrationOverrideDoc;
  } = {}) {
    this.sensorConfig = resolveConfig(options.sensorConfig);
    this.presets = mergeCalibrationOverrides(options.calibrationOverrides ?? {}, RMUC_905NM_MATERIAL_PRESETS);
    this.rng = createMid360Rng(options.seed ?? 0x360905);
  }

  resetSeed(seed: number): void { this.rng = createMid360Rng(seed); }
  getSensorConfig(): Readonly<Mid360SensorConfig> { return this.sensorConfig; }
  getPreset(id: string): Readonly<Nir905MaterialParams> | undefined { return this.presets[id]; }
  listPresets(): Readonly<Record<string, Readonly<Nir905MaterialParams>>> { return this.presets; }
  applyCalibrationOverrides(overrideDoc: Nir905CalibrationOverrideDoc): void {
    this.presets = mergeCalibrationOverrides(overrideDoc, this.presets);
  }

  private resolveCallOptions(overrides?: Mid360ModelCallOverrides): Mid360EvaluateOptions {
    return {
      ...overrides,
      rng: this.rng,
      presets: this.presets,
      sensorConfig: overrides?.sensorConfig ? { ...this.sensorConfig, ...overrides.sensorConfig } : this.sensorConfig,
    };
  }

  evaluate(input: Mid360SurfaceHitInput, overrides?: Mid360ModelCallOverrides): Mid360ReflectivityResult {
    return evaluateMid360Reflectivity(input, this.resolveCallOptions(overrides));
  }

  evaluateLayered(hits: ReadonlyArray<Mid360LayeredHit>, overrides?: Mid360ModelCallOverrides): Mid360LayeredRayResult {
    return evaluateMid360LayeredRay(hits, this.resolveCallOptions(overrides));
  }
}
