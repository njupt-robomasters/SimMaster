/**
 * Livox MID-360 905 nm Physical Reflectivity Model & Calibration Utilities.
 *
 * Implements the 3-layer 905 nm near-infrared optical forward model aligned with
 * official Livox MID-360 SDK2 point semantics:
 *  - uint8 reflectivity 0..150  : 0%..100% 905 nm Lambertian / Oren-Nayar diffuse
 *                                 + coaxial metallic/glossy specular glint.
 *  - uint8 reflectivity 151..255: Retro-reflective targets (3M tape, beacons, markers).
 *  - Official MID-360 uint8 `tag` byte bitfields (multi-return index + spatial/intensity confidence).
 *  - Deterministic seedable RNG for reproducible near-range saturation, low-SNR dropout,
 *    distance/reflectivity-scaled Gaussian noise, and transparent acrylic Fresnel echoes.
 *
 * Pure, decoupled simulation module (zero runtime UI/render/network dependencies).
 */

export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type Vec3Input = Vec3Like | readonly [number, number, number];

export interface Nir905MaterialParams {
  /** 905 nm diffuse hemispherical reflectance [0..1] (maps to 0..150 Lambertian counts). */
  rho_d: number;
  /** Coaxial metallic/glossy specular glint amplitude (intensity counts, >= 0). */
  k_s: number;
  /** Specular lobe half-width in (1 - cos(theta)) space (> 0, typical 0.03..0.15). */
  sigma_s: number;
  /** Modified Lambertian / Oren-Nayar incidence exponent (> 0; rough walls ~0.75..0.85). */
  alpha: number;
  /** Retro-reflective gain [0..1]. Values > 0 activate the Livox 151..255 retro curve. */
  g_retro: number;
  /** Transparent dielectric 905 nm transmission fraction [0..1] (0 = opaque, >0 = Fresnel glass/acrylic). */
  t_glass: number;
  /** Optional refractive index at 905 nm for transparent surfaces (default 1.52 for PC/acrylic). */
  ior?: number;
}

export type Rmuc905nmMaterialId =
  | 'carbon_matte'
  | 'anodized_black_aluminum'
  | 'arena_pvc_floor'
  | 'concrete_wall'
  | 'painted_wood_light'
  | 'marking_white'
  | 'marking_red_blue'
  | 'silver_cnc_brushed'
  | 'acrylic_fence'
  | 'retro_3m_tape';

/**
 * Default RMUC 905 nm material calibration presets.
 * Kept in 1-to-1 sync with `scripts/assets/nir905-materials.json`.
 */
export const RMUC_905NM_MATERIAL_PRESETS: Readonly<
  Record<Rmuc905nmMaterialId, Readonly<Nir905MaterialParams>>
> = Object.freeze({
  carbon_matte: Object.freeze({
    rho_d: 0.16,
    k_s: 2,
    sigma_s: 0.12,
    alpha: 0.88,
    g_retro: 0,
    t_glass: 0,
  }),
  anodized_black_aluminum: Object.freeze({
    rho_d: 0.13,
    k_s: 9,
    sigma_s: 0.075,
    alpha: 0.85,
    g_retro: 0,
    t_glass: 0,
  }),
  arena_pvc_floor: Object.freeze({
    rho_d: 0.31,
    k_s: 5,
    sigma_s: 0.1,
    alpha: 0.8,
    g_retro: 0,
    t_glass: 0,
  }),
  concrete_wall: Object.freeze({
    rho_d: 0.36,
    k_s: 0,
    sigma_s: 0.15,
    alpha: 0.78,
    g_retro: 0,
    t_glass: 0,
  }),
  painted_wood_light: Object.freeze({
    rho_d: 0.74,
    k_s: 8,
    sigma_s: 0.1,
    alpha: 0.8,
    g_retro: 0,
    t_glass: 0,
  }),
  marking_white: Object.freeze({
    rho_d: 0.84,
    k_s: 10,
    sigma_s: 0.12,
    alpha: 0.75,
    g_retro: 0,
    t_glass: 0,
  }),
  marking_red_blue: Object.freeze({
    rho_d: 0.62,
    k_s: 8,
    sigma_s: 0.12,
    alpha: 0.78,
    g_retro: 0,
    t_glass: 0,
  }),
  silver_cnc_brushed: Object.freeze({
    rho_d: 0.36,
    k_s: 92,
    sigma_s: 0.045,
    alpha: 0.82,
    g_retro: 0,
    t_glass: 0,
  }),
  acrylic_fence: Object.freeze({
    rho_d: 0.08,
    k_s: 22,
    sigma_s: 0.035,
    alpha: 0.9,
    g_retro: 0,
    t_glass: 0.88,
    ior: 1.52,
  }),
  retro_3m_tape: Object.freeze({
    rho_d: 0.85,
    k_s: 0,
    sigma_s: 0.1,
    alpha: 0.6,
    g_retro: 0.88,
    t_glass: 0,
  }),
});

export type Mid360ReturnIndex = 0 | 1 | 2 | 3;
export type Mid360ConfidenceLevel = 0 | 1 | 2;
export type Mid360ReturnMode = 'single' | 'dual';

/**
 * Official Livox MID-360 SDK2 point `tag` byte constants:
 * - Bits 7..6: Reserved (0)
 * - Bits 5..4: Return sequence (0 = 1st return, 1 = 2nd return, 2 = 3rd, 3 = 4th)
 * - Bits 3..2: Spatial position confidence (0 = normal, 1 = moderate noise, 2 = high noise)
 * - Bits 1..0: Intensity confidence (0 = normal, 1 = moderate noise, 2 = high noise)
 */
export const MID360_TAG_RETURN = Object.freeze({
  FIRST: 0 as Mid360ReturnIndex,
  SECOND: 1 as Mid360ReturnIndex,
  THIRD: 2 as Mid360ReturnIndex,
  FOURTH: 3 as Mid360ReturnIndex,
});

export const MID360_TAG_CONFIDENCE = Object.freeze({
  NORMAL: 0 as Mid360ConfidenceLevel,
  MODERATE_NOISE: 1 as Mid360ConfidenceLevel,
  HIGH_NOISE: 2 as Mid360ConfidenceLevel,
});

export interface Mid360DecodedTag {
  reserved: number;
  returnIndex: Mid360ReturnIndex;
  spatialConfidence: number;
  intensityConfidence: number;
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
  /** Minimum detectable range before optical blind zone (m). Default 0.1. */
  minRangeM: number;
  /** Maximum detection range (m). Default 70.0 (Livox MID-360 @ 80% reflectance). */
  maxRangeM: number;
  /** Near-range receiver saturation threshold (m). Default 0.8. */
  nearSaturationRangeM: number;
  /** Fractional intensity lift at R -> 0 under receiver saturation. Default 0.25. */
  nearSaturationGain: number;
  /** Additive intensity lift at R -> 0 under receiver saturation. Default 12.0. */
  nearSaturationBias: number;
  /** Reference distance for inverse-square SNR scaling (m). Default 12.0. */
  snrReferenceRangeM: number;
  /** Effective SNR where dropout probability equals 50%. Default 0.012. */
  snrDropoutThreshold: number;
  /** Logistic slope for SNR-based dropout probability curve. Default 4.0. */
  snrDropoutSlope: number;
  /** Minimum Gaussian intensity noise sigma (counts). Default 2.0. */
  noiseSigmaMin: number;
  /** Maximum Gaussian intensity noise sigma (counts). Default 6.0. */
  noiseSigmaMax: number;
  /** Minimum optical separation required to resolve a 2nd return in dual-return mode (m). Default 0.3. */
  dualReturnMinSeparationM: number;
  /** Sensor return mode: 'single' or 'dual'. Default 'single'. */
  returnMode: Mid360ReturnMode;
}

export const DEFAULT_MID360_SENSOR_CONFIG: Readonly<Mid360SensorConfig> = Object.freeze({
  minRangeM: 0.1,
  maxRangeM: 70.0,
  nearSaturationRangeM: 0.8,
  nearSaturationGain: 0.25,
  nearSaturationBias: 12.0,
  snrReferenceRangeM: 12.0,
  snrDropoutThreshold: 0.012,
  snrDropoutSlope: 4.0,
  noiseSigmaMin: 2.0,
  noiseSigmaMax: 6.0,
  dualReturnMinSeparationM: 0.3,
  returnMode: 'single',
});

/** Deterministic PRNG interface for reproducible sensor noise, dropout, and Fresnel draws. */
export interface Mid360Rng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Standard normal N(0, 1) sample via Box-Muller transform. */
  nextGaussian(): number;
}

/**
 * Create a fast, deterministic Mulberry32 + Box-Muller PRNG.
 * Same seed yields bit-for-bit identical sequences across platforms.
 */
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
  return value < min ? min : value > max ? max : value;
}

function toVec3Components(v: Vec3Input): [number, number, number] {
  if (Array.isArray(v)) {
    return [v[0], v[1], v[2]];
  }
  const obj = v as Vec3Like;
  return [obj.x, obj.y, obj.z];
}

/**
 * Compute cos(theta) between incoming ray direction `d` (pointing from sensor to surface)
 * and outward surface normal `n`: cos(theta) = max(0, n · (-d)).
 */
export function computeCosIncidence(
  rayDirection: Vec3Input,
  surfaceNormal: Vec3Input,
  doubleSided = false,
): number {
  const [dx, dy, dz] = toVec3Components(rayDirection);
  const [nx, ny, nz] = toVec3Components(surfaceNormal);
  const dLen = Math.hypot(dx, dy, dz);
  const nLen = Math.hypot(nx, ny, nz);
  if (dLen <= 1e-12 || nLen <= 1e-12) return 0;
  const dot = -(dx * nx + dy * ny + dz * nz) / (dLen * nLen);
  return doubleSided ? clamp(Math.abs(dot), 0, 1) : clamp(dot, 0, 1);
}

/** Schlick approximation of unpolarized Fresnel reflectance at dielectric interface. */
export function computeSchlickFresnel(cosTheta: number, ior = 1.52): number {
  const c = clamp(cosTheta, 0, 1);
  const safeIor = Math.max(1.0, ior);
  const r0 = ((safeIor - 1) / (safeIor + 1)) ** 2;
  return r0 + (1 - r0) * (1 - c) ** 5;
}

/**
 * Pure analytical 905 nm base reflectivity before distance saturation, noise, or dropout.
 * - Opaque diffuse/specular (`g_retro <= 0`): `0..150` (Lambertian/Oren-Nayar + specular glint).
 * - Retro-reflective (`g_retro > 0`): `151..255` (`150 + 105 * g_retro * cos^0.4(theta)`).
 */
export function computeBaseReflectivity905nm(
  material: Readonly<Nir905MaterialParams>,
  cosTheta: number,
): number {
  const c = clamp(cosTheta, 0, 1);
  if (c <= 0) return 0;

  if (material.g_retro > 0) {
    const g = clamp(material.g_retro, 0, 1);
    const retro = 150 + 105 * g * Math.pow(c, 0.4);
    return clamp(retro, 151, 255);
  }

  const rho = clamp(material.rho_d, 0, 1);
  const alpha = Math.max(0.05, material.alpha);
  const diffuse = 150 * rho * Math.pow(c, alpha);

  let specular = 0;
  if (material.k_s > 0 && material.sigma_s > 0) {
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
  if (rangeM >= config.nearSaturationRangeM || intensity <= 0) {
    return { intensity: clamp(intensity, 0, 255), saturated: false };
  }
  const factor = clamp((config.nearSaturationRangeM - rangeM) / config.nearSaturationRangeM, 0, 1);
  const lifted = intensity * (1 + config.nearSaturationGain * factor) + config.nearSaturationBias * factor;
  return {
    intensity: clamp(lifted, 0, 255),
    saturated: true,
  };
}

/**
 * Compute effective SNR and probabilistic low-SNR dropout rate.
 * Anchored to Livox MID-360 detection envelope (~40 m @ 10% reflectivity, ~70 m @ 80% reflectivity)
 * while remaining near-zero dropout in nominal RMUC arena ranges (1..20 m) on non-grazing targets.
 */
export function computeSnrAndDropout(
  baseIntensity: number,
  cosTheta: number,
  rangeM: number,
  config: Readonly<Mid360SensorConfig> = DEFAULT_MID360_SENSOR_CONFIG,
  attenuationFactor = 1.0,
): { snr: number; snrRatio: number; dropoutProbability: number } {
  if (
    !Number.isFinite(rangeM) ||
    rangeM < config.minRangeM ||
    rangeM > config.maxRangeM ||
    baseIntensity <= 0 ||
    cosTheta <= 1e-4 ||
    attenuationFactor <= 1e-4
  ) {
    return { snr: 0, snrRatio: 0, dropoutProbability: 1 };
  }

  const effectiveReflectance = (baseIntensity / 150) * Math.pow(clamp(cosTheta, 1e-4, 1), 0.35) * attenuationFactor;
  const snr = (effectiveReflectance * config.snrReferenceRangeM * config.snrReferenceRangeM) / Math.max(rangeM * rangeM, 0.25);
  const snrRatio = snr / Math.max(1e-6, config.snrDropoutThreshold);

  if (snrRatio >= 5.0) {
    return { snr, snrRatio, dropoutProbability: 0 };
  }

  const dropoutProbability = clamp(1 / (1 + Math.exp(config.snrDropoutSlope * (snrRatio - 1.0))), 0, 1);
  return { snr, snrRatio, dropoutProbability };
}

/**
 * Distance- and reflectivity-scaled Gaussian intensity noise sigma (default range 2..6 counts).
 * Increases with longer range and darker (lower photon count) targets.
 */
export function computeIntensityNoiseSigma(
  baseIntensity: number,
  rangeM: number,
  config: Readonly<Mid360SensorConfig> = DEFAULT_MID360_SENSOR_CONFIG,
): number {
  const rangeFactor = clamp((rangeM - 1.0) / 30.0, 0, 1);
  const darkFactor = clamp(1 - baseIntensity / 150, 0, 1);
  const blend = clamp(0.6 * rangeFactor + 0.4 * darkFactor, 0, 1);
  return config.noiseSigmaMin + (config.noiseSigmaMax - config.noiseSigmaMin) * blend;
}

export interface Mid360SurfaceHitInput {
  material: Readonly<Nir905MaterialParams> | Rmuc905nmMaterialId;
  /** Distance from sensor origin to surface intersection in meters. */
  rangeM: number;
  /** Precomputed cos(theta) in [0, 1]. If omitted, computed from rayDirection and surfaceNormal. */
  cosTheta?: number;
  /** Incoming ray unit direction (sensor -> surface). Used when cosTheta is omitted. */
  rayDirection?: Vec3Input;
  /** Outward surface normal. Used when cosTheta is omitted. */
  surfaceNormal?: Vec3Input;
  /** Treat thin geometry normals as double-sided when computing cosTheta. Default false. */
  doubleSided?: boolean;
  /** Optical attenuation factor (0..1) when ray already traversed a transparent barrier. Default 1. */
  attenuationFactor?: number;
  /** Multi-return sequence index (0 = 1st return, 1 = 2nd return). Default 0. */
  returnIndex?: Mid360ReturnIndex;
}

export interface Mid360EvaluateOptions {
  rng?: Mid360Rng;
  sensorConfig?: Partial<Mid360SensorConfig>;
  presets?: Readonly<Record<string, Readonly<Nir905MaterialParams>>>;
  /** Disable stochastic Gaussian intensity noise (useful for deterministic mean checks). */
  disableNoise?: boolean;
  /** Disable stochastic SNR dropout (out-of-range blind zone / max range still drops). */
  disableDropout?: boolean;
}

export interface Mid360ReflectivityResult {
  /** Whether this surface produced a valid Lidar point return. */
  hit: boolean;
  /** Official Livox MID-360 uint8 reflectivity (0..255; 0 if dropped or transmitted). */
  intensity: number;
  /** True when the point was lost to low SNR or sensor range limits. */
  dropped: boolean;
  /** True when a transparent (`t_glass > 0`) surface let the ray pass through without an echo. */
  transmitted: boolean;
  /** True when raycaster should continue tracing behind this hit (transmission or dual-return glass). */
  continueRay: boolean;
  /** Two-way optical throughput factor (0..1) for any surface traced behind this transparent layer. */
  transmissionAttenuation: number;
  /** Official Livox MID-360 uint8 tag byte (return index + spatial/intensity confidence). */
  tag: number;
  /** Return sequence index encoded into tag bits 5..4. */
  returnIndex: Mid360ReturnIndex;
  /** True if near-range receiver saturation (R < nearSaturationRangeM) lifted the signal. */
  saturated: boolean;
  /** Effective signal-to-noise ratio estimate. */
  snr: number;
  /** Computed dropout probability [0..1]. */
  dropoutProbability: number;
  /** Distance/reflectivity-scaled Gaussian noise standard deviation (counts). */
  noiseSigma: number;
  /** Continuous pre-noise intensity estimate prior to uint8 rounding. */
  rawIntensity: number;
  /** Schlick Fresnel reflectance when interacting with transparent (`t_glass > 0`) materials. */
  fresnelReflectance?: number;
}

function resolveMaterial(
  mat: Readonly<Nir905MaterialParams> | Rmuc905nmMaterialId,
  presets: Readonly<Record<string, Readonly<Nir905MaterialParams>>> = RMUC_905NM_MATERIAL_PRESETS,
): Readonly<Nir905MaterialParams> {
  if (typeof mat === 'string') {
    const found = presets[mat];
    if (!found) {
      throw new Error(`Unknown 905 nm material preset: "${mat}"`);
    }
    return found;
  }
  return mat;
}

function resolveCosTheta(input: Mid360SurfaceHitInput): number {
  if (typeof input.cosTheta === 'number') {
    return clamp(input.cosTheta, 0, 1);
  }
  if (input.rayDirection && input.surfaceNormal) {
    return computeCosIncidence(input.rayDirection, input.surfaceNormal, input.doubleSided ?? false);
  }
  throw new Error('Mid360SurfaceHitInput requires either `cosTheta` or (`rayDirection` + `surfaceNormal`).');
}

/**
 * Evaluate a single ray-surface intersection through the Livox MID-360 905 nm physical model.
 */
export function evaluateMid360Reflectivity(
  input: Mid360SurfaceHitInput,
  options: Mid360EvaluateOptions = {},
): Mid360ReflectivityResult {
  const config: Mid360SensorConfig = options.sensorConfig
    ? { ...DEFAULT_MID360_SENSOR_CONFIG, ...options.sensorConfig }
    : DEFAULT_MID360_SENSOR_CONFIG;
  const rng = options.rng ?? createMid360Rng(0x360905);
  const material = resolveMaterial(input.material, options.presets);
  const cosTheta = resolveCosTheta(input);
  const rangeM = input.rangeM;
  const returnIndex: Mid360ReturnIndex = input.returnIndex ?? 0;
  const attenuation = clamp(input.attenuationFactor ?? 1.0, 0, 1);

  // Hard range limits / back-facing rejection
  if (!Number.isFinite(rangeM) || rangeM < config.minRangeM || rangeM > config.maxRangeM || cosTheta <= 0) {
    return {
      hit: false,
      intensity: 0,
      dropped: true,
      transmitted: false,
      continueRay: false,
      transmissionAttenuation: 0,
      tag: encodeMid360PointTag({
        returnIndex,
        spatialConfidence: MID360_TAG_CONFIDENCE.HIGH_NOISE,
        intensityConfidence: MID360_TAG_CONFIDENCE.HIGH_NOISE,
      }),
      returnIndex,
      saturated: false,
      snr: 0,
      dropoutProbability: 1,
      noiseSigma: config.noiseSigmaMax,
      rawIntensity: 0,
    };
  }

  // Transparent polycarbonate / acrylic fence Fresnel interaction (`t_glass > 0`)
  if (material.t_glass > 0) {
    const tGlass = clamp(material.t_glass, 0, 1);
    const fresnel = computeSchlickFresnel(cosTheta, material.ior ?? 1.52);
    const normalGlint = Math.exp(-((1 - cosTheta) ** 2) / (2 * 0.03 * 0.03));
    const echoProb = clamp((1 - tGlass) + tGlass * clamp(0.42 * normalGlint + 0.58 * fresnel, 0.05, 0.85), 0, 1);
    const twoWayTransmission = clamp((tGlass * (1 - fresnel)) ** 2, 0.05, 0.98);
    const rawGlass = clamp((12 + 16 * normalGlint + 14 * fresnel) * attenuation, 10, 35);
    const noiseSigma = computeIntensityNoiseSigma(rawGlass, rangeM, config);
    const snrInfo = computeSnrAndDropout(rawGlass, cosTheta, rangeM, config, 1.0);

    const draw = rng.next();
    if (draw >= echoProb) {
      // Ray transmits cleanly through acrylic barrier to background wall/stands
      return {
        hit: false,
        intensity: 0,
        dropped: false,
        transmitted: true,
        continueRay: true,
        transmissionAttenuation: twoWayTransmission,
        tag: encodeMid360PointTag({ returnIndex }),
        returnIndex,
        saturated: false,
        snr: snrInfo.snr,
        dropoutProbability: snrInfo.dropoutProbability,
        noiseSigma,
        rawIntensity: 0,
        fresnelReflectance: fresnel,
      };
    }

    // Weak grazing/normal first-return echo (10..35)
    const sat = applyNearRangeSaturation(rawGlass, rangeM, config);
    const noisy = options.disableNoise ? sat.intensity : sat.intensity + rng.nextGaussian() * (noiseSigma * 0.5);
    const maxGlassOut = sat.saturated ? 55 : 35;
    const finalIntensity = Math.round(clamp(noisy, 10, maxGlassOut));
    const isGrazing = cosTheta < 0.35;

    return {
      hit: true,
      intensity: finalIntensity,
      dropped: false,
      transmitted: false,
      continueRay: config.returnMode === 'dual',
      transmissionAttenuation: twoWayTransmission,
      tag: encodeMid360PointTag({
        returnIndex,
        spatialConfidence: isGrazing ? MID360_TAG_CONFIDENCE.HIGH_NOISE : MID360_TAG_CONFIDENCE.MODERATE_NOISE,
        intensityConfidence: MID360_TAG_CONFIDENCE.MODERATE_NOISE,
      }),
      returnIndex,
      saturated: sat.saturated,
      snr: snrInfo.snr,
      dropoutProbability: snrInfo.dropoutProbability,
      noiseSigma,
      rawIntensity: sat.intensity,
      fresnelReflectance: fresnel,
    };
  }

  // Opaque diffuse / specular / retro-reflective surface
  const baseIntensity = computeBaseReflectivity905nm(material, cosTheta) * attenuation;
  const snrInfo = computeSnrAndDropout(baseIntensity, cosTheta, rangeM, config, 1.0);
  const noiseSigma = computeIntensityNoiseSigma(baseIntensity, rangeM, config);

  if (!options.disableDropout && snrInfo.dropoutProbability > 0 && rng.next() < snrInfo.dropoutProbability) {
    return {
      hit: false,
      intensity: 0,
      dropped: true,
      transmitted: false,
      continueRay: false,
      transmissionAttenuation: 0,
      tag: encodeMid360PointTag({
        returnIndex,
        spatialConfidence: MID360_TAG_CONFIDENCE.HIGH_NOISE,
        intensityConfidence: MID360_TAG_CONFIDENCE.HIGH_NOISE,
      }),
      returnIndex,
      saturated: false,
      snr: snrInfo.snr,
      dropoutProbability: snrInfo.dropoutProbability,
      noiseSigma,
      rawIntensity: baseIntensity,
    };
  }

  const sat = applyNearRangeSaturation(baseIntensity, rangeM, config);
  const noisy = options.disableNoise ? sat.intensity : sat.intensity + rng.nextGaussian() * noiseSigma;
  const maxAllowed = material.g_retro > 0 || sat.saturated ? 255 : 150;
  const finalIntensity = Math.round(clamp(noisy, 1, maxAllowed));

  const spatialConfidence: Mid360ConfidenceLevel =
    snrInfo.snrRatio < 1.5 || cosTheta < 0.2
      ? MID360_TAG_CONFIDENCE.MODERATE_NOISE
      : MID360_TAG_CONFIDENCE.NORMAL;
  const intensityConfidence: Mid360ConfidenceLevel =
    sat.saturated || snrInfo.snrRatio < 1.5
      ? MID360_TAG_CONFIDENCE.MODERATE_NOISE
      : MID360_TAG_CONFIDENCE.NORMAL;

  return {
    hit: true,
    intensity: finalIntensity,
    dropped: false,
    transmitted: false,
    continueRay: false,
    transmissionAttenuation: 0,
    tag: encodeMid360PointTag({
      returnIndex,
      spatialConfidence,
      intensityConfidence,
    }),
    returnIndex,
    saturated: sat.saturated,
    snr: snrInfo.snr,
    dropoutProbability: snrInfo.dropoutProbability,
    noiseSigma,
    rawIntensity: sat.intensity,
  };
}

export interface Mid360LayeredHit extends Omit<Mid360SurfaceHitInput, 'attenuationFactor' | 'returnIndex'> {
  /** Optional caller identifier (e.g. mesh/geom name) echoed back on emitted returns. */
  surfaceId?: string;
}

export interface Mid360LayeredReturn extends Mid360ReflectivityResult {
  surfaceId?: string;
  rangeM: number;
}

export interface Mid360LayeredRayResult {
  /** Ordered valid returns (0, 1, or up to 2 in dual-return mode). */
  returns: Mid360LayeredReturn[];
  /** True if the ray traversed at least one transparent (`t_glass > 0`) layer. */
  transmittedThroughTransparent: boolean;
  /** True if all encountered non-transmitted surfaces dropped due to low SNR / range limits. */
  dropped: boolean;
}

/**
 * Trace an ordered front-to-back list of ray intersections (e.g. acrylic fence followed by concrete wall),
 * handling Fresnel transmission, two-way optical attenuation, and MID-360 single/dual-return tag encoding.
 */
export function evaluateMid360LayeredRay(
  hits: ReadonlyArray<Mid360LayeredHit>,
  options: Mid360EvaluateOptions = {},
): Mid360LayeredRayResult {
  const config: Mid360SensorConfig = options.sensorConfig
    ? { ...DEFAULT_MID360_SENSOR_CONFIG, ...options.sensorConfig }
    : DEFAULT_MID360_SENSOR_CONFIG;
  const maxReturns = config.returnMode === 'dual' ? 2 : 1;
  const returns: Mid360LayeredReturn[] = [];
  let attenuation = 1.0;
  let transmittedThroughTransparent = false;
  let anyDropped = false;
  let lastReturnRangeM = -Infinity;

  for (const layer of hits) {
    if (returns.length >= maxReturns) break;
    if (returns.length > 0 && layer.rangeM - lastReturnRangeM < config.dualReturnMinSeparationM) {
      continue;
    }

    const returnIndex = returns.length as Mid360ReturnIndex;
    const result = evaluateMid360Reflectivity(
      {
        ...layer,
        attenuationFactor: attenuation,
        returnIndex,
      },
      options,
    );

    if (result.hit) {
      returns.push({
        ...result,
        surfaceId: layer.surfaceId,
        rangeM: layer.rangeM,
      });
      lastReturnRangeM = layer.rangeM;
    } else if (result.dropped) {
      anyDropped = true;
    }

    if (result.transmitted) {
      transmittedThroughTransparent = true;
    }

    if (result.continueRay && result.transmissionAttenuation > 0) {
      transmittedThroughTransparent = true;
      attenuation *= result.transmissionAttenuation;
      continue;
    }

    break;
  }

  return {
    returns,
    transmittedThroughTransparent,
    dropped: returns.length === 0 && anyDropped,
  };
}

/** Calibration JSON override document format (compatible with `scripts/assets/nir905-materials.json`). */
export interface Nir905CalibrationOverrideDoc {
  schemaVersion?: number;
  venueProfile?: string;
  presets?: Record<string, Partial<Nir905MaterialParams>>;
  materials?: Record<string, Partial<Nir905MaterialParams>>;
}

function assertFiniteInRange(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid nir905 parameter "${name}": expected finite number, received ${String(value)}`);
  }
  if (value < min || value > max) {
    throw new Error(`Invalid nir905 parameter "${name}": ${value} outside [${min}, ${max}]`);
  }
  return value;
}

/** Validate and normalize a complete `Nir905MaterialParams` record. */
export function validateNir905Params(candidate: Partial<Nir905MaterialParams>): Nir905MaterialParams {
  const rho_d = assertFiniteInRange('rho_d', candidate.rho_d, 0, 1);
  const k_s = assertFiniteInRange('k_s', candidate.k_s, 0, 255);
  const sigma_s = assertFiniteInRange('sigma_s', candidate.sigma_s, 0.005, 1.0);
  const alpha = assertFiniteInRange('alpha', candidate.alpha, 0.1, 3.0);
  const g_retro = assertFiniteInRange('g_retro', candidate.g_retro, 0, 1);
  const t_glass = assertFiniteInRange('t_glass', candidate.t_glass, 0, 1);
  const result: Nir905MaterialParams = { rho_d, k_s, sigma_s, alpha, g_retro, t_glass };
  if (candidate.ior !== undefined) {
    result.ior = assertFiniteInRange('ior', candidate.ior, 1.0, 2.5);
  }
  return result;
}

const DEFAULT_FALLBACK_MATERIAL: Readonly<Nir905MaterialParams> = Object.freeze({
  rho_d: 0.35,
  k_s: 0,
  sigma_s: 0.1,
  alpha: 0.82,
  g_retro: 0,
  t_glass: 0,
});

/**
 * Merge a declarative JSON venue calibration override onto a preset table without mutating inputs.
 * Supports both `{ presets: { ... } }` and `{ materials: { ... } }` layouts.
 */
export function mergeCalibrationOverrides(
  overrideDoc: Nir905CalibrationOverrideDoc,
  basePresets: Readonly<Record<string, Readonly<Nir905MaterialParams>>> = RMUC_905NM_MATERIAL_PRESETS,
): Record<string, Nir905MaterialParams> {
  const merged: Record<string, Nir905MaterialParams> = {};
  for (const [key, value] of Object.entries(basePresets)) {
    merged[key] = { ...value };
  }

  const incoming: Record<string, Partial<Nir905MaterialParams>> = {
    ...(overrideDoc.presets ?? {}),
    ...(overrideDoc.materials ?? {}),
  };

  for (const [key, patch] of Object.entries(incoming)) {
    const base = merged[key] ?? DEFAULT_FALLBACK_MATERIAL;
    merged[key] = validateNir905Params({ ...base, ...patch });
  }

  return merged;
}

/** Real Livox MID-360 calibration measurement at a single incidence angle (e.g. 0°, 30°, 60°). */
export interface Nir905ScanSample {
  /** Incidence angle in degrees (0° = normal incidence, 60° = oblique). */
  incidenceAngleDeg: number;
  /** Mean observed MID-360 uint8 intensity (0..255). */
  meanIntensity: number;
  /** Optional observed intensity standard deviation. */
  stdIntensity?: number;
  /** Optional range (m); if < 0.8 m, near-range saturation is compensated during fitting. */
  rangeM?: number;
  /** Optional fraction of rays passing through to background behind a transparent barrier (0..1). */
  transmissionRate?: number;
  /** Optional number of points averaged in this patch (used as regression weight). */
  sampleCount?: number;
}

export interface Nir905FitOptions {
  /** Force transparent dielectric fit mode. */
  isTransparent?: boolean;
  /** Force retro-reflective fit mode. */
  isRetroReflective?: boolean;
  /** Sensor config used to undo near-range saturation if samples were collected at R < 0.8 m. */
  sensorConfig?: Partial<Mid360SensorConfig>;
}

export interface Nir905FitResult {
  params: Nir905MaterialParams;
  mode: 'diffuse' | 'specular' | 'retro' | 'transparent';
  rmse: number;
  maxAbsError: number;
  sampleCount: number;
}

function invertNearRangeSaturation(
  measured: number,
  rangeM: number | undefined,
  config: Readonly<Mid360SensorConfig>,
): number {
  if (rangeM === undefined || rangeM >= config.nearSaturationRangeM || measured >= 254.5) {
    return measured;
  }
  const factor = clamp((config.nearSaturationRangeM - rangeM) / config.nearSaturationRangeM, 0, 1);
  return clamp((measured - config.nearSaturationBias * factor) / (1 + config.nearSaturationGain * factor), 0, 255);
}

function evaluateFitError(
  params: Nir905MaterialParams,
  prepared: ReadonlyArray<{ cosTheta: number; intensity: number; weight: number }>,
): { weightedMse: number; rmse: number; maxAbsError: number } {
  let weightedSq = 0;
  let totalWeight = 0;
  let sumSq = 0;
  let maxAbsError = 0;
  for (const s of prepared) {
    const pred = computeBaseReflectivity905nm(params, s.cosTheta);
    const err = pred - s.intensity;
    const absErr = Math.abs(err);
    if (absErr > maxAbsError) maxAbsError = absErr;
    sumSq += err * err;
    weightedSq += s.weight * err * err;
    totalWeight += s.weight;
  }
  return {
    weightedMse: weightedSq / Math.max(1e-9, totalWeight),
    rmse: Math.sqrt(sumSq / Math.max(1, prepared.length)),
    maxAbsError,
  };
}

function fitLogLinearDiffuse(
  pts: ReadonlyArray<{ cosTheta: number; intensity: number; weight: number }>,
): { rho_d: number; alpha: number } {
  const valid = pts.filter((p) => p.cosTheta > 0.05 && p.intensity > 0.5);
  if (valid.length === 0) {
    return { rho_d: 0.3, alpha: 0.82 };
  }
  if (valid.length === 1) {
    const p = valid[0];
    const alpha = 0.82;
    const rho_d = clamp(p.intensity / (150 * Math.pow(p.cosTheta, alpha)), 0.02, 1.0);
    return { rho_d, alpha };
  }

  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const p of valid) {
    const x = Math.log(p.cosTheta);
    const y = Math.log(p.intensity);
    const w = p.weight;
    sw += w;
    sx += w * x;
    sy += w * y;
    sxx += w * x * x;
    sxy += w * x * y;
  }
  const denom = sw * sxx - sx * sx;
  if (Math.abs(denom) < 1e-9) {
    const meanI = valid.reduce((acc, p) => acc + p.intensity * p.weight, 0) / sw;
    return { rho_d: clamp(meanI / 150, 0.02, 1.0), alpha: 0.82 };
  }
  const alpha = clamp((sw * sxy - sx * sy) / denom, 0.35, 1.5);
  const intercept = (sy - alpha * sx) / sw;
  const rho_d = clamp(Math.exp(intercept) / 150, 0.02, 1.0);
  return { rho_d, alpha };
}

function coordinateRefine(
  initial: Nir905MaterialParams,
  prepared: ReadonlyArray<{ cosTheta: number; intensity: number; weight: number }>,
  optimizeSpecular: boolean,
): { params: Nir905MaterialParams; weightedMse: number; rmse: number; maxAbsError: number } {
  let best: Nir905MaterialParams = { ...initial };
  let bestErr = evaluateFitError(best, prepared);

  const steps: Array<{ key: 'rho_d' | 'alpha' | 'k_s' | 'sigma_s'; delta: number; min: number; max: number }> = [
    { key: 'rho_d', delta: 0.06, min: 0.01, max: 1.0 },
    { key: 'alpha', delta: 0.12, min: 0.35, max: 1.5 },
  ];
  if (optimizeSpecular) {
    steps.push(
      { key: 'k_s', delta: 16, min: 0, max: 150 },
      { key: 'sigma_s', delta: 0.025, min: 0.015, max: 0.35 },
    );
  }

  for (let round = 0; round < 10; round++) {
    const scale = Math.pow(0.55, round);
    let improved = false;
    for (const s of steps) {
      const step = s.delta * scale;
      for (const dir of [-1, 1]) {
        const candidate: Nir905MaterialParams = {
          ...best,
          [s.key]: clamp(best[s.key] + dir * step, s.min, s.max),
        };
        const err = evaluateFitError(candidate, prepared);
        if (err.weightedMse + 1e-9 < bestErr.weightedMse) {
          best = candidate;
          bestErr = err;
          improved = true;
        }
      }
    }
    if (!improved && round >= 5) break;
  }

  return { params: best, ...bestErr };
}

/**
 * Fit 905 nm optical parameters `(rho_d, k_s, sigma_s, alpha, g_retro, t_glass)` from real
 * Livox MID-360 incidence-angle scans (e.g. 0° / 30° / 60° point-cloud patch statistics).
 */
export function fitMaterialFromRealScans(
  samples: ReadonlyArray<Nir905ScanSample>,
  options: Nir905FitOptions = {},
): Nir905FitResult {
  if (samples.length === 0) {
    throw new Error('fitMaterialFromRealScans requires at least 1 real scan sample.');
  }

  const config: Mid360SensorConfig = options.sensorConfig
    ? { ...DEFAULT_MID360_SENSOR_CONFIG, ...options.sensorConfig }
    : DEFAULT_MID360_SENSOR_CONFIG;

  const prepared = samples.map((s) => {
    const angleDeg = clamp(s.incidenceAngleDeg, 0, 89.5);
    const cosTheta = Math.cos((angleDeg * Math.PI) / 180);
    const intensity = invertNearRangeSaturation(clamp(s.meanIntensity, 0, 255), s.rangeM, config);
    const weight = Math.max(1, s.sampleCount ?? 1);
    return {
      angleDeg,
      cosTheta,
      intensity,
      weight,
      transmissionRate: s.transmissionRate,
    };
  });

  // 1. Transparent polycarbonate / acrylic fence detection
  const transSamples = prepared.filter((s) => typeof s.transmissionRate === 'number');
  const meanTransmission =
    transSamples.length > 0
      ? transSamples.reduce((acc, s) => acc + (s.transmissionRate ?? 0) * s.weight, 0) /
        transSamples.reduce((acc, s) => acc + s.weight, 0)
      : 0;

  if (options.isTransparent || meanTransmission > 0.25) {
    const tGlass = clamp(meanTransmission > 0 ? meanTransmission : RMUC_905NM_MATERIAL_PRESETS.acrylic_fence.t_glass, 0.05, 0.99);
    const params: Nir905MaterialParams = {
      ...RMUC_905NM_MATERIAL_PRESETS.acrylic_fence,
      t_glass: Number(tGlass.toFixed(4)),
    };
    return {
      params,
      mode: 'transparent',
      rmse: 0,
      maxAbsError: 0,
      sampleCount: samples.length,
    };
  }

  // 2. Retro-reflective material detection (Livox 151..255 band)
  const maxIntensity = Math.max(...prepared.map((s) => s.intensity));
  if (options.isRetroReflective || maxIntensity > 150.5) {
    let num = 0;
    let den = 0;
    for (const s of prepared) {
      const x = 105 * Math.pow(s.cosTheta, 0.4);
      const y = s.intensity - 150;
      num += s.weight * x * y;
      den += s.weight * x * x;
    }
    const gRetro = clamp(den > 1e-9 ? num / den : 0.85, 0.05, 1.0);
    const params: Nir905MaterialParams = {
      rho_d: 0.85,
      k_s: 0,
      sigma_s: 0.1,
      alpha: 0.6,
      g_retro: Number(gRetro.toFixed(4)),
      t_glass: 0,
    };
    const err = evaluateFitError(params, prepared);
    return {
      params,
      mode: 'retro',
      rmse: err.rmse,
      maxAbsError: err.maxAbsError,
      sampleCount: samples.length,
    };
  }

  // 3. Diffuse vs Diffuse + Coaxial Specular Glint model selection
  const initDiffuse = fitLogLinearDiffuse(prepared);
  const diffuseFit = coordinateRefine(
    {
      rho_d: initDiffuse.rho_d,
      k_s: 0,
      sigma_s: 0.1,
      alpha: initDiffuse.alpha,
      g_retro: 0,
      t_glass: 0,
    },
    prepared,
    false,
  );

  // Try specular fit initialized from oblique angles (>= 20°)
  const oblique = prepared.filter((s) => s.angleDeg >= 20);
  const baseForSpec = oblique.length >= 2 ? fitLogLinearDiffuse(oblique) : initDiffuse;
  const nearNormal = [...prepared].sort((a, b) => a.angleDeg - b.angleDeg)[0];
  const expectedDiffuseNearNormal = 150 * baseForSpec.rho_d * Math.pow(nearNormal.cosTheta, baseForSpec.alpha);
  const initialKs = clamp(nearNormal.intensity - expectedDiffuseNearNormal, 0, 150);

  let bestSpec = diffuseFit;
  if (initialKs >= 2.0 && prepared.length >= 2) {
    const sigmaGrid = [0.025, 0.04, 0.055, 0.08, 0.11, 0.16];
    for (const sigma of sigmaGrid) {
      const candidate = coordinateRefine(
        {
          rho_d: baseForSpec.rho_d,
          k_s: initialKs,
          sigma_s: sigma,
          alpha: baseForSpec.alpha,
          g_retro: 0,
          t_glass: 0,
        },
        prepared,
        true,
      );
      if (candidate.weightedMse < bestSpec.weightedMse) {
        bestSpec = candidate;
      }
    }
  }

  const useSpecular = bestSpec.params.k_s >= 3.0 && bestSpec.rmse + 0.5 < diffuseFit.rmse;
  const chosen = useSpecular ? bestSpec : diffuseFit;
  const roundedParams: Nir905MaterialParams = {
    rho_d: Number(chosen.params.rho_d.toFixed(4)),
    k_s: Number((useSpecular ? chosen.params.k_s : 0).toFixed(3)),
    sigma_s: Number(chosen.params.sigma_s.toFixed(4)),
    alpha: Number(chosen.params.alpha.toFixed(4)),
    g_retro: 0,
    t_glass: 0,
  };

  return {
    params: roundedParams,
    mode: useSpecular ? 'specular' : 'diffuse',
    rmse: chosen.rmse,
    maxAbsError: chosen.maxAbsError,
    sampleCount: samples.length,
  };
}

/**
 * Stateful convenience wrapper combining a deterministic RNG, calibration presets,
 * and Livox MID-360 sensor configuration.
 */
export class Mid360ReflectivityModel {
  private presets: Record<string, Nir905MaterialParams>;
  private sensorConfig: Mid360SensorConfig;
  private rng: Mid360Rng;

  constructor(options: {
    seed?: number;
    sensorConfig?: Partial<Mid360SensorConfig>;
    calibrationOverrides?: Nir905CalibrationOverrideDoc;
  } = {}) {
    this.sensorConfig = { ...DEFAULT_MID360_SENSOR_CONFIG, ...(options.sensorConfig ?? {}) };
    this.presets = options.calibrationOverrides
      ? mergeCalibrationOverrides(options.calibrationOverrides, RMUC_905NM_MATERIAL_PRESETS)
      : mergeCalibrationOverrides({}, RMUC_905NM_MATERIAL_PRESETS);
    this.rng = createMid360Rng(options.seed ?? 0x360905);
  }

  resetSeed(seed: number): void {
    this.rng = createMid360Rng(seed);
  }

  getSensorConfig(): Readonly<Mid360SensorConfig> {
    return this.sensorConfig;
  }

  getPreset(id: string): Readonly<Nir905MaterialParams> | undefined {
    return this.presets[id];
  }

  listPresets(): Readonly<Record<string, Readonly<Nir905MaterialParams>>> {
    return this.presets;
  }

  applyCalibrationOverrides(overrideDoc: Nir905CalibrationOverrideDoc): void {
    this.presets = mergeCalibrationOverrides(overrideDoc, this.presets);
  }

  evaluate(
    input: Mid360SurfaceHitInput,
    overrides?: Omit<Mid360EvaluateOptions, 'rng' | 'presets' | 'sensorConfig'> & {
      sensorConfig?: Partial<Mid360SensorConfig>;
    },
  ): Mid360ReflectivityResult {
    return evaluateMid360Reflectivity(input, {
      ...overrides,
      rng: this.rng,
      presets: this.presets,
      sensorConfig: overrides?.sensorConfig
        ? { ...this.sensorConfig, ...overrides.sensorConfig }
        : this.sensorConfig,
    });
  }

  evaluateLayered(
    hits: ReadonlyArray<Mid360LayeredHit>,
    overrides?: Omit<Mid360EvaluateOptions, 'rng' | 'presets' | 'sensorConfig'> & {
      sensorConfig?: Partial<Mid360SensorConfig>;
    },
  ): Mid360LayeredRayResult {
    return evaluateMid360LayeredRay(hits, {
      ...overrides,
      rng: this.rng,
      presets: this.presets,
      sensorConfig: overrides?.sensorConfig
        ? { ...this.sensorConfig, ...overrides.sensorConfig }
        : this.sensorConfig,
    });
  }
}
