/** Deterministic 905 nm material and receiver response shared by forward evaluation and calibration. */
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

/** Default RMUC 905 nm material presets; kept in 1-to-1 sync with `experiments/calibration/mid360-905nm/nir905-materials.json`. */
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

export type Mid360ReturnMode = 'single' | 'dual';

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

export function clamp(value: number, min: number, max: number): number {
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

export function resolveMaterial(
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

/** Energy crosses a transparent layer once on the way out and once on the return path. */
export function twoWayThroughput(transmission: number, fresnel: number): number {
  return clamp((transmission * (1 - fresnel)) ** 2, 0, 1);
}

/** Draws for the echo and receiver noise belong to the caller, after deterministic optical evaluation. */
export function glassResponse(material: Readonly<Nir905MaterialParams>, cosTheta: number, attenuation: number) {
  const tGlass = clamp(material.t_glass, 0, 1);
  const fresnel = computeSchlickFresnel(cosTheta, material.ior ?? 1.52);
  const normalGlint = Math.exp(-((1 - cosTheta) ** 2) / (2 * 0.03 * 0.03));
  const echoProb = clamp((1 - tGlass) + tGlass * clamp(0.42 * normalGlint + 0.58 * fresnel, 0.05, 0.85), 0, 1);
  const twoWayTransmission = twoWayThroughput(tGlass, fresnel);
  const rawGlass = clamp(12 + 16 * normalGlint + 14 * fresnel, 10, 35) * attenuation;
  return { echoProb, twoWayTransmission, rawGlass, fresnel };
}
