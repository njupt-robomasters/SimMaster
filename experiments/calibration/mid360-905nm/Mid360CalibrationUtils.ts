/**
 * Livox MID-360 905 nm Calibration Schema Validation, Venue Override Merging,
 * and Real-Scan Optical Parameter Fitting.
 *
 * Extracted from `Mid360ReflectivityModel.ts` for maintainability and re-exported
 * 100% from `Mid360ReflectivityModel.ts`.
 */

import {
  DEFAULT_MID360_SENSOR_CONFIG,
  RMUC_905NM_MATERIAL_PRESETS,
  computeBaseReflectivity905nm,
  type Mid360SensorConfig,
  type Nir905MaterialParams,
} from './mid360/optics';

/** Calibration JSON override document format (compatible with `experiments/calibration/mid360-905nm/nir905-materials.json`). */
export interface Nir905CalibrationOverrideDoc {
  schemaVersion?: number;
  venueProfile?: string;
  presets?: Record<string, Partial<Nir905MaterialParams>>;
  materials?: Record<string, Partial<Nir905MaterialParams>>;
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

const DEFAULT_FALLBACK_MATERIAL: Readonly<Nir905MaterialParams> = Object.freeze({
  rho_d: 0.35,
  k_s: 0,
  sigma_s: 0.1,
  alpha: 0.82,
  g_retro: 0,
  t_glass: 0,
});

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return value < min ? min : value > max ? max : value;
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
  if (!candidate || typeof candidate !== 'object') {
    throw new Error(`Invalid nir905 parameters: expected object, received ${String(candidate)}`);
  }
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

/**
 * Merge a declarative JSON venue calibration override onto a preset table without mutating inputs.
 * Supports both `{ presets: { ... } }` and `{ materials: { ... } }` layouts (`materials` layers on top of `presets`).
 */
export function mergeCalibrationOverrides(
  overrideDoc: Nir905CalibrationOverrideDoc,
  basePresets: Readonly<Record<string, Readonly<Nir905MaterialParams>>> = RMUC_905NM_MATERIAL_PRESETS,
): Record<string, Nir905MaterialParams> {
  const merged: Record<string, Nir905MaterialParams> = {};
  for (const [key, value] of Object.entries(basePresets)) {
    merged[key] = { ...value };
  }

  for (const layer of [overrideDoc?.presets, overrideDoc?.materials]) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [key, patch] of Object.entries(layer)) {
      const base = merged[key] ?? DEFAULT_FALLBACK_MATERIAL;
      merged[key] = validateNir905Params({ ...base, ...patch });
    }
  }

  return merged;
}

interface PreparedSample {
  angleDeg: number;
  cosTheta: number;
  intensity: number;
  weight: number;
  transmissionRate?: number;
}

function invertNearRangeSaturation(
  measured: number,
  rangeM: number | undefined,
  config: Readonly<Mid360SensorConfig>,
): number {
  if (
    rangeM === undefined ||
    !Number.isFinite(rangeM) ||
    config.nearSaturationRangeM <= 0 ||
    rangeM >= config.nearSaturationRangeM ||
    measured >= 254.5
  ) {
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
  const alpha = clamp((sw * sxy - sx * sy) / denom, 0.25, 2.0);
  const intercept = (sy - alpha * sx) / sw;
  const rho_d = clamp(Math.exp(intercept) / 150, 0.01, 1.0);
  return { rho_d, alpha };
}

/**
 * Adaptive pattern-search coordinate descent with coupled `(rho_d, k_s)` iso-normal moves
 * so diffuse/specular trade-off valleys converge accurately without premature step decay.
 */
function coordinateRefine(
  initial: Nir905MaterialParams,
  prepared: ReadonlyArray<{ cosTheta: number; intensity: number; weight: number }>,
  optimizeSpecular: boolean,
): { params: Nir905MaterialParams; weightedMse: number; rmse: number; maxAbsError: number } {
  let best: Nir905MaterialParams = { ...initial };
  let bestErr = evaluateFitError(best, prepared);

  const steps: Array<{ key: 'rho_d' | 'alpha' | 'k_s' | 'sigma_s'; delta: number; min: number; max: number }> = [
    { key: 'rho_d', delta: 0.08, min: 0.0, max: 1.0 },
    { key: 'alpha', delta: 0.15, min: 0.2, max: 2.5 },
  ];
  if (optimizeSpecular) {
    steps.push(
      { key: 'k_s', delta: 20, min: 0, max: 150 },
      { key: 'sigma_s', delta: 0.03, min: 0.01, max: 0.4 },
    );
  }

  let scale = 1.0;
  for (let iter = 0; iter < 60 && scale > 1e-4; iter++) {
    let improved = false;

    for (const s of steps) {
      const step = s.delta * scale;
      for (const dir of [-1, 1]) {
        const nextVal = clamp(best[s.key] + dir * step, s.min, s.max);
        if (nextVal === best[s.key]) continue;
        const candidate: Nir905MaterialParams = { ...best, [s.key]: nextVal };
        const err = evaluateFitError(candidate, prepared);
        if (err.weightedMse + 1e-11 < bestErr.weightedMse) {
          best = candidate;
          bestErr = err;
          improved = true;
          break;
        }
      }
    }

    // Coupled move along the I(0°) = 150*rho_d + k_s ridge to break diffuse/specular correlation
    if (optimizeSpecular) {
      const deltaRho = 0.05 * scale;
      for (const dir of [-1, 1]) {
        const candRho = clamp(best.rho_d + dir * deltaRho, 0.0, 1.0);
        const actualDelta = candRho - best.rho_d;
        if (Math.abs(actualDelta) < 1e-9) continue;
        const candKs = clamp(best.k_s - 150 * actualDelta, 0, 150);
        const candidate: Nir905MaterialParams = { ...best, rho_d: candRho, k_s: candKs };
        const err = evaluateFitError(candidate, prepared);
        if (err.weightedMse + 1e-11 < bestErr.weightedMse) {
          best = candidate;
          bestErr = err;
          improved = true;
          break;
        }
      }
    }

    if (!improved) {
      scale *= 0.5;
    }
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

  const prepared: PreparedSample[] = samples.map((s, idx) => {
    if (!Number.isFinite(s.incidenceAngleDeg) || !Number.isFinite(s.meanIntensity)) {
      throw new Error(`Invalid scan sample at index ${idx}: incidenceAngleDeg and meanIntensity must be finite.`);
    }
    const angleDeg = clamp(s.incidenceAngleDeg, 0, 89.5);
    const cosTheta = Math.cos((angleDeg * Math.PI) / 180);
    const intensity = invertNearRangeSaturation(clamp(s.meanIntensity, 0, 255), s.rangeM, config);
    const weight =
      typeof s.sampleCount === 'number' && Number.isFinite(s.sampleCount) ? Math.max(1, s.sampleCount) : 1;
    const transmissionRate =
      typeof s.transmissionRate === 'number' && Number.isFinite(s.transmissionRate)
        ? clamp(s.transmissionRate, 0, 1)
        : undefined;
    return { angleDeg, cosTheta, intensity, weight, transmissionRate };
  });

  // 1. Transparent polycarbonate / acrylic fence detection
  const transSamples = prepared.filter((s) => s.transmissionRate !== undefined);
  const meanTransmission =
    transSamples.length > 0
      ? transSamples.reduce((acc, s) => acc + (s.transmissionRate ?? 0) * s.weight, 0) /
        transSamples.reduce((acc, s) => acc + s.weight, 0)
      : 0;

  if (options.isTransparent || meanTransmission > 0.25) {
    const tGlass = clamp(
      meanTransmission > 0 ? meanTransmission : RMUC_905NM_MATERIAL_PRESETS.acrylic_fence.t_glass,
      0.05,
      0.99,
    );
    const params: Nir905MaterialParams = {
      ...RMUC_905NM_MATERIAL_PRESETS.acrylic_fence,
      t_glass: Number(tGlass.toFixed(4)),
    };
    return { params, mode: 'transparent', rmse: 0, maxAbsError: 0, sampleCount: samples.length };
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
    { rho_d: initDiffuse.rho_d, k_s: 0, sigma_s: 0.1, alpha: initDiffuse.alpha, g_retro: 0, t_glass: 0 },
    prepared,
    false,
  );

  const oblique = prepared.filter((s) => s.angleDeg >= 20);
  const baseForSpec = oblique.length >= 2 ? fitLogLinearDiffuse(oblique) : initDiffuse;
  const nearNormal = [...prepared].sort((a, b) => a.angleDeg - b.angleDeg)[0];
  const expectedDiffuseNearNormal = 150 * baseForSpec.rho_d * Math.pow(nearNormal.cosTheta, baseForSpec.alpha);
  const initialKs = clamp(nearNormal.intensity - expectedDiffuseNearNormal, 0, 150);

  let bestSpec = diffuseFit;
  if ((initialKs >= 2.0 && prepared.length >= 2) || prepared.length >= 3) {
    const seedKs = initialKs >= 2.0 ? initialKs : 10;
    const sigmaGrid = [0.025, 0.04, 0.055, 0.08, 0.11, 0.16];
    for (const sigma of sigmaGrid) {
      const candidate = coordinateRefine(
        { rho_d: baseForSpec.rho_d, k_s: seedKs, sigma_s: sigma, alpha: baseForSpec.alpha, g_retro: 0, t_glass: 0 },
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
  const finalErr = evaluateFitError(roundedParams, prepared);

  return {
    params: roundedParams,
    mode: useSpecular ? 'specular' : 'diffuse',
    rmse: finalErr.rmse,
    maxAbsError: finalErr.maxAbsError,
    sampleCount: samples.length,
  };
}
