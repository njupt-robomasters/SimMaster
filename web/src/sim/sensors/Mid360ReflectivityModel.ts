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

export {
  validateNir905Params,
  mergeCalibrationOverrides,
  fitMaterialFromRealScans,
  type Nir905CalibrationOverrideDoc,
  type Nir905ScanSample,
  type Nir905FitOptions,
  type Nir905FitResult,
} from './Mid360CalibrationUtils';

export interface Vec3Like { readonly x: number; readonly y: number; readonly z: number; }
export type Vec3Input = Vec3Like | readonly [number, number, number];

export interface Nir905MaterialParams {
  rho_d: number;   // 905 nm diffuse hemispherical reflectance [0..1] (maps to 0..150 counts)
  k_s: number;     // Coaxial metallic/glossy specular glint amplitude (counts, >= 0)
  sigma_s: number; // Specular lobe half-width in (1 - cos(theta)) space (> 0)
  alpha: number;   // Modified Lambertian / Oren-Nayar incidence exponent (> 0)
  g_retro: number; // Retro-reflective gain [0..1]; > 0 activates Livox 151..255 retro curve
  t_glass: number; // Transparent dielectric 905 nm transmission [0..1] (0 = opaque)
  ior?: number;    // Optional 905 nm refractive index for transparent surfaces (default 1.52)
}

export type Rmuc905nmMaterialId =
  | 'carbon_matte' | 'anodized_black_aluminum' | 'arena_pvc_floor' | 'concrete_wall' | 'painted_wood_light'
  | 'marking_white' | 'marking_red_blue' | 'silver_cnc_brushed' | 'acrylic_fence' | 'retro_3m_tape'
  | 'matte_black_polycarbonate';

/** Default RMUC 905 nm material presets; kept in 1-to-1 sync with `scripts/assets/nir905-materials.json`. */
export const RMUC_905NM_MATERIAL_PRESETS: Readonly<
  Record<Rmuc905nmMaterialId, Readonly<Nir905MaterialParams>>
> = Object.freeze({
  carbon_matte: Object.freeze({ rho_d: 0.16, k_s: 2, sigma_s: 0.12, alpha: 0.88, g_retro: 0, t_glass: 0 }),
  anodized_black_aluminum: Object.freeze({ rho_d: 0.13, k_s: 9, sigma_s: 0.075, alpha: 0.85, g_retro: 0, t_glass: 0 }),
  arena_pvc_floor: Object.freeze({ rho_d: 0.31, k_s: 5, sigma_s: 0.1, alpha: 0.8, g_retro: 0, t_glass: 0 }),
  concrete_wall: Object.freeze({ rho_d: 0.36, k_s: 0, sigma_s: 0.15, alpha: 0.78, g_retro: 0, t_glass: 0 }),
  painted_wood_light: Object.freeze({ rho_d: 0.74, k_s: 8, sigma_s: 0.1, alpha: 0.8, g_retro: 0, t_glass: 0 }),
  marking_white: Object.freeze({ rho_d: 0.84, k_s: 10, sigma_s: 0.12, alpha: 0.75, g_retro: 0, t_glass: 0 }),
  marking_red_blue: Object.freeze({ rho_d: 0.62, k_s: 8, sigma_s: 0.12, alpha: 0.78, g_retro: 0, t_glass: 0 }),
  silver_cnc_brushed: Object.freeze({ rho_d: 0.36, k_s: 92, sigma_s: 0.045, alpha: 0.82, g_retro: 0, t_glass: 0 }),
  acrylic_fence: Object.freeze({ rho_d: 0.08, k_s: 22, sigma_s: 0.035, alpha: 0.9, g_retro: 0, t_glass: 0.88, ior: 1.52 }),
  matte_black_polycarbonate: Object.freeze({ rho_d: 0.06, k_s: 4, sigma_s: 0.12, alpha: 0.90, g_retro: 0, t_glass: 0 }),
  retro_3m_tape: Object.freeze({ rho_d: 0.85, k_s: 0, sigma_s: 0.1, alpha: 0.6, g_retro: 0.88, t_glass: 0 }),
});

export type Mid360ReturnIndex = 0 | 1 | 2 | 3;
export type Mid360ConfidenceLevel = 0 | 1 | 2;
export type Mid360ReturnMode = 'single' | 'dual';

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

export interface Mid360SensorConfig {
  minRangeM: number;                // Optical blind zone min range (m), default 0.1
  maxRangeM: number;                // Max detection range (m), default 70.0 (@ 80% reflectance)
  nearSaturationRangeM: number;     // Receiver saturation onset range (m), default 0.8
  nearSaturationGain: number;       // Multiplicative lift at R -> 0, default 0.25
  nearSaturationBias: number;       // Additive lift at R -> 0, default 12.0
  snrReferenceRangeM: number;       // Inverse-square SNR reference distance (m), default 12.0
  snrDropoutThreshold: number;      // Effective SNR for 50% dropout, default 0.012
  snrDropoutSlope: number;          // Logistic slope for dropout curve, default 4.0
  noiseSigmaMin: number;            // Minimum Gaussian intensity noise sigma (counts), default 2.0
  noiseSigmaMax: number;            // Maximum Gaussian intensity noise sigma (counts), default 6.0
  dualReturnMinSeparationM: number; // Min separation for 2nd return in dual mode (m), default 0.3
  returnMode: Mid360ReturnMode;     // 'single' | 'dual', default 'single'
}

export const DEFAULT_MID360_SENSOR_CONFIG: Readonly<Mid360SensorConfig> = Object.freeze({
  minRangeM: 0.1, maxRangeM: 70.0,
  nearSaturationRangeM: 0.8, nearSaturationGain: 0.25, nearSaturationBias: 12.0,
  snrReferenceRangeM: 12.0, snrDropoutThreshold: 0.012, snrDropoutSlope: 4.0,
  noiseSigmaMin: 2.0, noiseSigmaMax: 6.0,
  dualReturnMinSeparationM: 0.3, returnMode: 'single',
});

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

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return value < min ? min : value > max ? max : value;
}

function toVec3Components(v: Vec3Input): [number, number, number] {
  if (Array.isArray(v)) return [v[0], v[1], v[2]];
  const obj = v as Vec3Like;
  return [obj.x, obj.y, obj.z];
}

/** Compute cos(theta) = max(0, n · (-d)) between incoming ray `d` and outward normal `n`. */
export function computeCosIncidence(
  rayDirection: Vec3Input,
  surfaceNormal: Vec3Input,
  doubleSided = false,
): number {
  const [dx, dy, dz] = toVec3Components(rayDirection);
  const [nx, ny, nz] = toVec3Components(surfaceNormal);
  const dLen = Math.hypot(dx, dy, dz);
  const nLen = Math.hypot(nx, ny, nz);
  if (!Number.isFinite(dLen) || !Number.isFinite(nLen) || dLen <= 1e-12 || nLen <= 1e-12) return 0;
  const dot = -((dx / dLen) * (nx / nLen) + (dy / dLen) * (ny / nLen) + (dz / dLen) * (nz / nLen));
  if (!Number.isFinite(dot)) return 0;
  return doubleSided ? clamp(Math.abs(dot), 0, 1) : clamp(dot, 0, 1);
}

/** Schlick approximation of unpolarized Fresnel reflectance at dielectric interface. */
export function computeSchlickFresnel(cosTheta: number, ior = 1.52): number {
  const c = Number.isFinite(cosTheta) ? clamp(cosTheta, 0, 1) : 0;
  const safeIor = Number.isFinite(ior) ? Math.max(1.0, ior) : 1.52;
  const r0 = ((safeIor - 1) / (safeIor + 1)) ** 2;
  return r0 + (1 - r0) * (1 - c) ** 5;
}

/**
 * Analytical 905 nm base reflectivity prior to saturation, noise, or dropout:
 *  - Diffuse/specular (`g_retro <= 0`): `[0..150]`
 *  - Retro-reflective (`g_retro > 0`): `[151..255]` (`150 + 105 * g_retro * cos^0.4(theta)`)
 */
export function computeBaseReflectivity905nm(
  material: Readonly<Nir905MaterialParams>,
  cosTheta: number,
): number {
  if (!Number.isFinite(cosTheta)) return 0;
  const c = clamp(cosTheta, 0, 1);
  if (c <= 0) return 0;

  if (Number.isFinite(material.g_retro) && material.g_retro > 0) {
    return clamp(150 + 105 * clamp(material.g_retro, 0, 1) * Math.pow(c, 0.4), 151, 255);
  }

  const rho = clamp(material.rho_d, 0, 1);
  const alpha = Number.isFinite(material.alpha) ? Math.max(0.05, material.alpha) : 0.82;
  const diffuse = 150 * rho * Math.pow(c, alpha);

  let specular = 0;
  if (Number.isFinite(material.k_s) && material.k_s > 0 && Number.isFinite(material.sigma_s) && material.sigma_s > 0) {
    const delta = 1 - c;
    specular = material.k_s * Math.exp(-(delta * delta) / (2 * material.sigma_s * material.sigma_s));
  }
  return clamp(diffuse + specular, 0, 150);
}

/** Apply MID-360 near-range receiver saturation lift for R < nearSaturationRangeM (default 0.8 m). */
export function applyNearRangeSaturation(
  intensity: number,
  rangeM: number,
  config: Readonly<Mid360SensorConfig> = DEFAULT_MID360_SENSOR_CONFIG,
): { intensity: number; saturated: boolean } {
  const invalid = !Number.isFinite(intensity) || !Number.isFinite(rangeM) || config.nearSaturationRangeM <= 0;
  if (invalid || rangeM >= config.nearSaturationRangeM || intensity <= 0) {
    return { intensity: Number.isFinite(intensity) ? clamp(intensity, 0, 255) : 0, saturated: false };
  }
  const factor = clamp((config.nearSaturationRangeM - rangeM) / config.nearSaturationRangeM, 0, 1);
  const lifted = intensity * (1 + config.nearSaturationGain * factor) + config.nearSaturationBias * factor;
  return { intensity: clamp(lifted, 0, 255), saturated: true };
}

/** Effective SNR and probabilistic dropout curve anchored to Livox MID-360 detection envelope. */
export function computeSnrAndDropout(
  baseIntensity: number,
  cosTheta: number,
  rangeM: number,
  config: Readonly<Mid360SensorConfig> = DEFAULT_MID360_SENSOR_CONFIG,
  attenuationFactor = 1.0,
): { snr: number; snrRatio: number; dropoutProbability: number } {
  const allFinite =
    Number.isFinite(rangeM) && Number.isFinite(baseIntensity) && Number.isFinite(cosTheta) && Number.isFinite(attenuationFactor);
  if (
    !allFinite || rangeM < config.minRangeM || rangeM > config.maxRangeM ||
    baseIntensity <= 0 || cosTheta <= 1e-4 || attenuationFactor <= 1e-4
  ) {
    return { snr: 0, snrRatio: 0, dropoutProbability: 1 };
  }

  const effectiveReflectance = (baseIntensity / 150) * Math.pow(clamp(cosTheta, 1e-4, 1), 0.35) * attenuationFactor;
  const snr = (effectiveReflectance * config.snrReferenceRangeM * config.snrReferenceRangeM) / Math.max(rangeM * rangeM, 0.25);
  const snrRatio = snr / Math.max(1e-6, config.snrDropoutThreshold);
  if (snrRatio >= 5.0) return { snr, snrRatio, dropoutProbability: 0 };

  const dropoutProbability = clamp(1 / (1 + Math.exp(config.snrDropoutSlope * (snrRatio - 1.0))), 0, 1);
  return { snr, snrRatio, dropoutProbability };
}

/** Distance- and reflectivity-scaled Gaussian intensity noise sigma (default 2..6 counts). */
export function computeIntensityNoiseSigma(
  baseIntensity: number,
  rangeM: number,
  config: Readonly<Mid360SensorConfig> = DEFAULT_MID360_SENSOR_CONFIG,
): number {
  if (!Number.isFinite(baseIntensity) || !Number.isFinite(rangeM)) return config.noiseSigmaMax;
  const rangeFactor = clamp((rangeM - 1.0) / 30.0, 0, 1);
  const darkFactor = clamp(1 - baseIntensity / 150, 0, 1);
  const blend = clamp(0.6 * rangeFactor + 0.4 * darkFactor, 0, 1);
  return config.noiseSigmaMin + (config.noiseSigmaMax - config.noiseSigmaMin) * blend;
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

function resolveMaterial(
  mat: Readonly<Nir905MaterialParams> | Rmuc905nmMaterialId | (string & {}),
  presets: Readonly<Record<string, Readonly<Nir905MaterialParams>>> = RMUC_905NM_MATERIAL_PRESETS,
): Readonly<Nir905MaterialParams> {
  if (typeof mat === 'string') {
    const found = presets[mat];
    if (!found) throw new Error(`Unknown 905 nm material preset: "${mat}"`);
    return found;
  }
  return mat;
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
    const tGlass = clamp(material.t_glass, 0, 1);
    const fresnel = computeSchlickFresnel(cosTheta, material.ior ?? 1.52);
    const normalGlint = Math.exp(-((1 - cosTheta) ** 2) / (2 * 0.03 * 0.03));
    const echoProb = clamp((1 - tGlass) + tGlass * clamp(0.42 * normalGlint + 0.58 * fresnel, 0.05, 0.85), 0, 1);
    // Two-way energy conservation: T_1way = t_glass * (1 - R_fresnel) <= 1 - R_fresnel
    const twoWayTransmission = clamp((tGlass * (1 - fresnel)) ** 2, 0, 1);
    const rawGlass = clamp(12 + 16 * normalGlint + 14 * fresnel, 10, 35) * attenuation;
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
      attenuation *= clamp((clamp(mat.t_glass, 0, 1) * (1 - fresnel)) ** 2, 0, 1);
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
