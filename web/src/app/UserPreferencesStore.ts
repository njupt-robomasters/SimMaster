import {
  DEFAULT_RENDER_QUALITY,
  isNativeAdapterId,
  NATIVE_KEY_BINDINGS,
  MCU_BACKEND_LABELS,
  type McuBackend,
  type CameraImagingPreset,
  type GpuPreference,
  type IspProfile,
  type NativeKeyBindingsConfig,
  type QualityPreset,
  type RenderBackendId,
  type RenderQualityConfig,
  type RobotAppearanceConfig,
  type RobotCncFinish,
  type RobotPlateFinish,
} from '@/contracts';
import {
  DEFAULT_ROBOT_PARAMETERS,
  type AutoAimMode,
  type ChassisPriority,
  type RobotParameters,
  type WeaponPriority,
} from '@/sim/types';

export const USER_PREFERENCES_STORAGE_KEY = 'simmaster.prefs.v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistedPlayerUiPrefs {
  showCrosshair?: boolean;
  showMinimap?: boolean;
  showCustomUi?: boolean;
  keyboardControlSource?: 'official' | 'custom';
  videoOrientation?: 'normal' | 'reversed';
}

export interface PersistedPlayerPrefs {
  autoAimMode?: AutoAimMode;
  sensitivity?: number;
  chassisPriority?: ChassisPriority;
  weaponPriority?: WeaponPriority;
  muzzleSpeedMps?: number;
  uiPrefs?: PersistedPlayerUiPrefs;
}

export interface PersistedOscilloscopeChannel {
  signalId: string;
  visible: boolean;
  color: string;
}

export interface PersistedOscilloscopePrefs {
  selectedChannels?: PersistedOscilloscopeChannel[];
  timebaseSec?: number;
  autoScale?: boolean;
  normalize?: boolean;
}

export interface PersistedAlgorithmPeripheralsPrefs {
  cdcSerialEnabled?: boolean;
  cameraEnabled?: boolean;
  mid360UdpEnabled?: boolean;
  cameraMode?: 'uvc-mjpeg' | 'hikvision-u3v';
  cameraWidth?: number;
  cameraHeight?: number;
  cameraFps?: number;
  selectedWslDistro?: string;
}

export interface UserPreferencesV1 {
  version: 1;
  renderQuality?: Partial<RenderQualityConfig>;
  robotAppearance?: RobotAppearanceConfig;
  activeRenderBackendId?: RenderBackendId;
  keyBindings?: Partial<NativeKeyBindingsConfig>;
  playerPrefs?: PersistedPlayerPrefs;
  directControlParams?: Partial<RobotParameters>;
  mcuBackend?: McuBackend;
  mcuSupplyVoltageV?: number;
  mcuBatteryResistanceMOhm?: number;
  oscilloscope?: PersistedOscilloscopePrefs;
  algorithmPeripherals?: PersistedAlgorithmPeripheralsPrefs;
}

export interface UserPreferencesPatch {
  renderQuality?: Partial<RenderQualityConfig>;
  robotAppearance?: RobotAppearanceConfig;
  activeRenderBackendId?: RenderBackendId;
  keyBindings?: Partial<NativeKeyBindingsConfig>;
  playerPrefs?: PersistedPlayerPrefs;
  directControlParams?: Partial<RobotParameters>;
  mcuBackend?: McuBackend;
  mcuSupplyVoltageV?: number;
  mcuBatteryResistanceMOhm?: number;
  oscilloscope?: PersistedOscilloscopePrefs;
  algorithmPeripherals?: PersistedAlgorithmPeripheralsPrefs;
}

const VALID_QUALITY_PRESETS = new Set<QualityPreset>(['low', 'medium', 'high', 'ultra']);
const VALID_GPU_PREFERENCES = new Set<GpuPreference>(['auto', 'high-performance', 'low-power']);
const VALID_PLATE_FINISHES = new Set<RobotPlateFinish>(['carbon', 'matte', 'green', 'amber']);
const VALID_CNC_FINISHES = new Set<RobotCncFinish>(['anodized', 'raw']);
const VALID_ISP_PROFILES = new Set<IspProfile>(['clean', 'fpv-link', 'hikvision-low-exp', 'custom']);
const VALID_RENDER_BACKENDS = new Set<RenderBackendId>([
  'three-webgpu',
  'three-webgl2',
  'render-shm',
  'wgpu-native',
]);
const VALID_AUTO_AIM_MODES = new Set<AutoAimMode>(['off', 'enemy', 'both']);
const VALID_CHASSIS_PRIORITIES = new Set<ChassisPriority>(['power', 'health']);
const VALID_WEAPON_PRIORITIES = new Set<WeaponPriority>(['burst', 'cooling']);
const VALID_KEYBIND_KEYS = new Set<string>(Object.keys(NATIVE_KEY_BINDINGS));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampFinite(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(min, Math.min(max, value));
}

function clampInt(value: unknown, min: number, max: number): number | undefined {
  const n = clampFinite(value, min, max);
  return n !== undefined ? Math.round(n) : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function resolveDefaultStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function sanitizeImagingPreset(
  raw: unknown,
  fallback: CameraImagingPreset,
): CameraImagingPreset | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: CameraImagingPreset = { ...fallback };
  let hasAny = false;

  const autoExposure = asBoolean(raw.autoExposure);
  if (autoExposure !== undefined) {
    out.autoExposure = autoExposure;
    hasAny = true;
  }
  const exposureEv = clampFinite(raw.exposureEv, -6.0, 6.0);
  if (exposureEv !== undefined) {
    out.exposureEv = exposureEv;
    hasAny = true;
  }
  const exposureMs = clampFinite(raw.exposureMs, 0.1, 30.0);
  if (exposureMs !== undefined) {
    out.exposureMs = exposureMs;
    hasAny = true;
  }
  const gainDb = clampFinite(raw.gainDb, 0.0, 24.0);
  if (gainDb !== undefined) {
    out.gainDb = gainDb;
    hasAny = true;
  }
  const temperature = clampFinite(raw.temperature, -0.3, 0.3);
  if (temperature !== undefined) {
    out.temperature = temperature;
    hasAny = true;
  }
  const tint = clampFinite(raw.tint, -0.2, 0.2);
  if (tint !== undefined) {
    out.tint = tint;
    hasAny = true;
  }
  const contrast = clampFinite(raw.contrast, 0.5, 1.6);
  if (contrast !== undefined) {
    out.contrast = contrast;
    hasAny = true;
  }
  const saturation = clampFinite(raw.saturation, 0.0, 2.0);
  if (saturation !== undefined) {
    out.saturation = saturation;
    hasAny = true;
  }
  const gamma = clampFinite(raw.gamma, 0.65, 1.5);
  if (gamma !== undefined) {
    out.gamma = gamma;
    hasAny = true;
  }
  const bloomStrength = clampFinite(raw.bloomStrength, 0.0, 0.45);
  if (bloomStrength !== undefined) {
    out.bloomStrength = bloomStrength;
    hasAny = true;
  }
  const bloomThreshold = clampFinite(raw.bloomThreshold, 0.1, 4.0);
  if (bloomThreshold !== undefined) {
    out.bloomThreshold = bloomThreshold;
    hasAny = true;
  }
  if (typeof raw.ispProfile === 'string' && VALID_ISP_PROFILES.has(raw.ispProfile as IspProfile)) {
    out.ispProfile = raw.ispProfile as IspProfile;
    hasAny = true;
  }

  return hasAny ? out : undefined;
}

function sanitizeAppearance(raw: unknown): RobotAppearanceConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: RobotAppearanceConfig = {};
  if (
    typeof raw.plateFinish === 'string' &&
    VALID_PLATE_FINISHES.has(raw.plateFinish as RobotPlateFinish)
  ) {
    out.plateFinish = raw.plateFinish as RobotPlateFinish;
  }
  if (
    typeof raw.cncFinish === 'string' &&
    VALID_CNC_FINISHES.has(raw.cncFinish as RobotCncFinish)
  ) {
    out.cncFinish = raw.cncFinish as RobotCncFinish;
  }
  return Object.keys(out).length ? out : undefined;
}

function sanitizeRenderQuality(raw: unknown): Partial<RenderQualityConfig> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Partial<RenderQualityConfig> = {};

  if (typeof raw.preset === 'string' && VALID_QUALITY_PRESETS.has(raw.preset as QualityPreset)) {
    out.preset = raw.preset as QualityPreset;
  }
  const renderScale = clampFinite(raw.renderScale, 0.5, 1.5);
  if (renderScale !== undefined) out.renderScale = renderScale;

  const shadows = asBoolean(raw.shadows);
  if (shadows !== undefined) out.shadows = shadows;
  const msaa = asBoolean(raw.msaa);
  if (msaa !== undefined) out.msaa = msaa;
  const planarReflections = asBoolean(raw.planarReflections);
  if (planarReflections !== undefined) out.planarReflections = planarReflections;
  const simulatedRayTracing = asBoolean(raw.simulatedRayTracing);
  if (simulatedRayTracing !== undefined) out.simulatedRayTracing = simulatedRayTracing;
  const bloom = asBoolean(raw.bloom);
  if (bloom !== undefined) out.bloom = bloom;
  const rayTracing = asBoolean(raw.rayTracing);
  if (rayTracing !== undefined) out.rayTracing = rayTracing;

  const maxFps = clampInt(raw.maxFps, 0, 360);
  if (maxFps !== undefined) out.maxFps = maxFps;

  if (
    typeof raw.gpuPreference === 'string' &&
    VALID_GPU_PREFERENCES.has(raw.gpuPreference as GpuPreference)
  ) {
    out.gpuPreference = raw.gpuPreference as GpuPreference;
  }
  if (raw.selectedAdapterId === null) {
    out.selectedAdapterId = null;
  } else if (isNativeAdapterId(raw.selectedAdapterId)) {
    out.selectedAdapterId = raw.selectedAdapterId;
  }

  const mainImaging = sanitizeImagingPreset(raw.mainImaging, DEFAULT_RENDER_QUALITY.mainImaging);
  if (mainImaging) out.mainImaging = mainImaging;

  const aimbotImaging = sanitizeImagingPreset(raw.aimbotImaging, DEFAULT_RENDER_QUALITY.aimbotImaging);
  if (aimbotImaging) out.aimbotImaging = aimbotImaging;

  const aimbotExposureMs = clampFinite(raw.aimbotExposureMs, 0.1, 30.0);
  if (aimbotExposureMs !== undefined) out.aimbotExposureMs = aimbotExposureMs;

  const previewAimbotCamera = asBoolean(raw.previewAimbotCamera);
  if (previewAimbotCamera !== undefined) out.previewAimbotCamera = previewAimbotCamera;
  const showOverheadHealthBars = asBoolean(raw.showOverheadHealthBars);
  if (showOverheadHealthBars !== undefined) out.showOverheadHealthBars = showOverheadHealthBars;

  const cameraFovDeg = clampInt(raw.cameraFovDeg, 45, 105);
  if (cameraFovDeg !== undefined) out.cameraFovDeg = cameraFovDeg;

  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeKeyBindings(raw: unknown): Partial<NativeKeyBindingsConfig> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Partial<NativeKeyBindingsConfig> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!VALID_KEYBIND_KEYS.has(k)) continue;
    if (typeof v === 'string' && v.trim().length > 0 && v.length <= 32) {
      out[k as keyof NativeKeyBindingsConfig] = v.trim();
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePlayerUiPrefs(raw: unknown): PersistedPlayerUiPrefs | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: PersistedPlayerUiPrefs = {};
  const showCrosshair = asBoolean(raw.showCrosshair);
  if (showCrosshair !== undefined) out.showCrosshair = showCrosshair;
  const showMinimap = asBoolean(raw.showMinimap);
  if (showMinimap !== undefined) out.showMinimap = showMinimap;
  const showCustomUi = asBoolean(raw.showCustomUi);
  if (showCustomUi !== undefined) out.showCustomUi = showCustomUi;
  if (raw.keyboardControlSource === 'official' || raw.keyboardControlSource === 'custom') {
    out.keyboardControlSource = raw.keyboardControlSource;
  }
  if (raw.videoOrientation === 'normal' || raw.videoOrientation === 'reversed') {
    out.videoOrientation = raw.videoOrientation;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePlayerPrefs(raw: unknown): PersistedPlayerPrefs | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: PersistedPlayerPrefs = {};
  if (typeof raw.autoAimMode === 'string' && VALID_AUTO_AIM_MODES.has(raw.autoAimMode as AutoAimMode)) {
    out.autoAimMode = raw.autoAimMode as AutoAimMode;
  }
  const sensitivity = clampInt(raw.sensitivity, 1, 100);
  if (sensitivity !== undefined) out.sensitivity = sensitivity;
  if (
    typeof raw.chassisPriority === 'string' &&
    VALID_CHASSIS_PRIORITIES.has(raw.chassisPriority as ChassisPriority)
  ) {
    out.chassisPriority = raw.chassisPriority as ChassisPriority;
  }
  if (
    typeof raw.weaponPriority === 'string' &&
    VALID_WEAPON_PRIORITIES.has(raw.weaponPriority as WeaponPriority)
  ) {
    out.weaponPriority = raw.weaponPriority as WeaponPriority;
  }
  const muzzleSpeedMps = clampFinite(raw.muzzleSpeedMps, 10, 35);
  if (muzzleSpeedMps !== undefined) out.muzzleSpeedMps = muzzleSpeedMps;
  const uiPrefs = sanitizePlayerUiPrefs(raw.uiPrefs);
  if (uiPrefs) out.uiPrefs = uiPrefs;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeDirectControlParams(raw: unknown): Partial<RobotParameters> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Partial<RobotParameters> = {};

  const moveSpeed = clampFinite(raw.directControlMoveSpeedMps, 0.5, 6.0);
  if (moveSpeed !== undefined) out.directControlMoveSpeedMps = moveSpeed;
  const spinRate = clampFinite(raw.directControlSpinRateRadS, 0, 25);
  if (spinRate !== undefined) out.directControlSpinRateRadS = spinRate;
  const moveAccel = clampFinite(raw.directControlMoveAccelMps2, 1, 50);
  if (moveAccel !== undefined) out.directControlMoveAccelMps2 = moveAccel;
  const spinAccel = clampFinite(raw.directControlSpinAccelRadS2, 5, 300);
  if (spinAccel !== undefined) out.directControlSpinAccelRadS2 = spinAccel;
  const jumpHeight = clampFinite(raw.jumpHeightM, 0.1, 1.0);
  if (jumpHeight !== undefined) out.jumpHeightM = jumpHeight;
  const wheelFriction = clampFinite(raw.wheelFriction, 0.01, 3.0);
  if (wheelFriction !== undefined) out.wheelFriction = wheelFriction;

  const superCap = asBoolean(raw.superCapEnabled);
  if (superCap !== undefined) out.superCapEnabled = superCap;
  const unlimitedPower = asBoolean(raw.chassisUnlimitedPower);
  if (unlimitedPower !== undefined) out.chassisUnlimitedPower = unlimitedPower;

  const muzzleSpeed = clampFinite(raw.projectileMuzzleSpeedMps, 10, 35);
  if (muzzleSpeed !== undefined) out.projectileMuzzleSpeedMps = muzzleSpeed;
  const fireRate = clampFinite(raw.directControlFireRateHz, 1, 30);
  if (fireRate !== undefined) out.directControlFireRateHz = fireRate;
  const speedRange = clampFinite(raw.projectileSpeedRangeMps, 0, 5);
  if (speedRange !== undefined) out.projectileSpeedRangeMps = speedRange;
  const heavyMuzzleSpeed = clampFinite(raw.heavyMuzzleSpeedMps, 10, 35);
  if (heavyMuzzleSpeed !== undefined) out.heavyMuzzleSpeedMps = heavyMuzzleSpeed;
  const heavySpeedRange = clampFinite(raw.heavySpeedRangeMps, 0, 5);
  if (heavySpeedRange !== undefined) out.heavySpeedRangeMps = heavySpeedRange;
  const dispersion = clampFinite(raw.dispersionDistanceM, 0, 20);
  if (dispersion !== undefined) out.dispersionDistanceM = dispersion;

  const heatProt = asBoolean(raw.directControlHeatProtectionEnabled);
  if (heatProt !== undefined) out.directControlHeatProtectionEnabled = heatProt;

  if (typeof raw.autoAimMode === 'string' && VALID_AUTO_AIM_MODES.has(raw.autoAimMode as AutoAimMode)) {
    out.autoAimMode = raw.autoAimMode as AutoAimMode;
  }
  const autoAimFov = clampFinite(raw.autoAimFovDeg, 10, 120);
  if (autoAimFov !== undefined) out.autoAimFovDeg = autoAimFov;

  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeOscilloscopePrefs(raw: unknown): PersistedOscilloscopePrefs | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: PersistedOscilloscopePrefs = {};

  if (Array.isArray(raw.selectedChannels)) {
    const seen = new Set<string>();
    const channels: PersistedOscilloscopeChannel[] = [];
    for (const item of raw.selectedChannels) {
      if (channels.length >= 32) break;
      if (!isPlainObject(item)) continue;
      if (typeof item.signalId !== 'string' || item.signalId.trim().length === 0 || item.signalId.length > 96) {
        continue;
      }
      const signalId = item.signalId.trim();
      if (seen.has(signalId)) continue;
      const color =
        typeof item.color === 'string' && item.color.trim().length > 0 && item.color.length <= 32
          ? item.color.trim()
          : '#00D4FF';
      const visible = typeof item.visible === 'boolean' ? item.visible : true;
      seen.add(signalId);
      channels.push({ signalId, visible, color });
    }
    out.selectedChannels = channels;
  }

  const timebaseSec = clampFinite(raw.timebaseSec, 1, 120);
  if (timebaseSec !== undefined) out.timebaseSec = timebaseSec;
  const autoScale = asBoolean(raw.autoScale);
  if (autoScale !== undefined) out.autoScale = autoScale;
  const normalize = asBoolean(raw.normalize);
  if (normalize !== undefined) out.normalize = normalize;

  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeAlgorithmPeripherals(
  raw: unknown,
): PersistedAlgorithmPeripheralsPrefs | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: PersistedAlgorithmPeripheralsPrefs = {};

  const cdcSerialEnabled = asBoolean(raw.cdcSerialEnabled);
  if (cdcSerialEnabled !== undefined) out.cdcSerialEnabled = cdcSerialEnabled;
  const cameraEnabled = asBoolean(raw.cameraEnabled);
  if (cameraEnabled !== undefined) out.cameraEnabled = cameraEnabled;
  const mid360UdpEnabled = asBoolean(raw.mid360UdpEnabled);
  if (mid360UdpEnabled !== undefined) out.mid360UdpEnabled = mid360UdpEnabled;

  if (raw.cameraMode === 'uvc-mjpeg' || raw.cameraMode === 'hikvision-u3v') {
    out.cameraMode = raw.cameraMode;
  }
  const cameraWidth = clampInt(raw.cameraWidth, 64, 1440);
  if (cameraWidth !== undefined) out.cameraWidth = cameraWidth & ~1;
  const cameraHeight = clampInt(raw.cameraHeight, 64, 1080);
  if (cameraHeight !== undefined) out.cameraHeight = cameraHeight & ~1;
  const cameraFps = clampInt(raw.cameraFps, 10, 240);
  if (cameraFps !== undefined) out.cameraFps = cameraFps;

  if (typeof raw.selectedWslDistro === 'string') {
    const trimmed = raw.selectedWslDistro.trim();
    if (trimmed.length > 0 && trimmed.length <= 128) {
      out.selectedWslDistro = trimmed;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePreferencesRecord(raw: unknown): UserPreferencesV1 {
  const out: UserPreferencesV1 = { version: 1 };
  if (!isPlainObject(raw)) return out;

  const appearance = sanitizeAppearance(raw.robotAppearance);
  if (appearance) out.robotAppearance = appearance;
  const renderQuality = sanitizeRenderQuality(raw.renderQuality);
  if (renderQuality) out.renderQuality = renderQuality;

  const rawBackendId = raw.activeRenderBackendId;
  if (
    typeof rawBackendId === 'string' &&
    VALID_RENDER_BACKENDS.has(rawBackendId as RenderBackendId)
  ) {
    out.activeRenderBackendId = rawBackendId as RenderBackendId;
  }

  const keyBindings = sanitizeKeyBindings(raw.keyBindings);
  if (keyBindings) out.keyBindings = keyBindings;

  const playerPrefs = sanitizePlayerPrefs(raw.playerPrefs);
  if (playerPrefs) out.playerPrefs = playerPrefs;

  const directControlParams = sanitizeDirectControlParams(raw.directControlParams);
  if (directControlParams) out.directControlParams = directControlParams;

  if (typeof raw.mcuBackend === 'string' && Object.hasOwn(MCU_BACKEND_LABELS, raw.mcuBackend)) {
    out.mcuBackend = raw.mcuBackend as McuBackend;
  }
  const mcuSupplyVoltageV = clampFinite(raw.mcuSupplyVoltageV, 18, 26);
  if (mcuSupplyVoltageV !== undefined) out.mcuSupplyVoltageV = mcuSupplyVoltageV;

  const mcuBatteryResistanceMOhm = clampInt(raw.mcuBatteryResistanceMOhm, 0, 100);
  if (mcuBatteryResistanceMOhm !== undefined) {
    out.mcuBatteryResistanceMOhm = mcuBatteryResistanceMOhm;
  }

  const oscilloscope = sanitizeOscilloscopePrefs(raw.oscilloscope);
  if (oscilloscope) out.oscilloscope = oscilloscope;

  const algorithmPeripherals = sanitizeAlgorithmPeripherals(raw.algorithmPeripherals);
  if (algorithmPeripherals) out.algorithmPeripherals = algorithmPeripherals;

  return out;
}

/**
 * Synchronously reads and sanitizes unified Tier-2 user preferences from `localStorage['simmaster.prefs.v1']`.
 * Corrupt or partial JSON safely degrades to `{ version: 1 }` and never throws during boot.
 */
export function readUserPreferences(storage?: StorageLike | null): UserPreferencesV1 {
  const store = resolveDefaultStorage(storage);
  if (!store) return { version: 1 };
  try {
    const raw = store.getItem(USER_PREFERENCES_STORAGE_KEY);
    if (!raw) return { version: 1 };
    const parsed: unknown = JSON.parse(raw);
    return sanitizePreferencesRecord(parsed);
  } catch {
    return { version: 1 };
  }
}

/**
 * Deep-merges, validates/clamps, and synchronously persists a partial patch into `localStorage['simmaster.prefs.v1']`.
 */
export function patchUserPreferences(
  patch: UserPreferencesPatch,
  storage?: StorageLike | null,
): UserPreferencesV1 {
  const current = readUserPreferences(storage);
  const mergedRaw: UserPreferencesV1 = {
    version: 1,
    robotAppearance: { ...current.robotAppearance, ...patch.robotAppearance },
    ...(current.renderQuality || patch.renderQuality
      ? {
          renderQuality: {
            ...current.renderQuality,
            ...patch.renderQuality,
            ...(current.renderQuality?.mainImaging || patch.renderQuality?.mainImaging
              ? {
                  mainImaging: {
                    ...DEFAULT_RENDER_QUALITY.mainImaging,
                    ...current.renderQuality?.mainImaging,
                    ...patch.renderQuality?.mainImaging,
                  },
                }
              : {}),
            ...(current.renderQuality?.aimbotImaging || patch.renderQuality?.aimbotImaging
              ? {
                  aimbotImaging: {
                    ...DEFAULT_RENDER_QUALITY.aimbotImaging,
                    ...current.renderQuality?.aimbotImaging,
                    ...patch.renderQuality?.aimbotImaging,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(patch.activeRenderBackendId !== undefined
      ? { activeRenderBackendId: patch.activeRenderBackendId }
      : current.activeRenderBackendId !== undefined
        ? { activeRenderBackendId: current.activeRenderBackendId }
        : {}),
    ...(current.keyBindings || patch.keyBindings
      ? { keyBindings: { ...current.keyBindings, ...patch.keyBindings } }
      : {}),
    ...(current.playerPrefs || patch.playerPrefs
      ? {
          playerPrefs: {
            ...current.playerPrefs,
            ...patch.playerPrefs,
            ...(current.playerPrefs?.uiPrefs || patch.playerPrefs?.uiPrefs
              ? {
                  uiPrefs: {
                    ...current.playerPrefs?.uiPrefs,
                    ...patch.playerPrefs?.uiPrefs,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(current.directControlParams || patch.directControlParams
      ? {
          directControlParams: {
            ...current.directControlParams,
            ...patch.directControlParams,
          },
        }
      : {}),
    mcuBackend: patch.mcuBackend ?? current.mcuBackend,
    ...(patch.mcuSupplyVoltageV !== undefined
      ? { mcuSupplyVoltageV: patch.mcuSupplyVoltageV }
      : current.mcuSupplyVoltageV !== undefined
        ? { mcuSupplyVoltageV: current.mcuSupplyVoltageV }
        : {}),
    ...(patch.mcuBatteryResistanceMOhm !== undefined
      ? { mcuBatteryResistanceMOhm: patch.mcuBatteryResistanceMOhm }
      : current.mcuBatteryResistanceMOhm !== undefined
        ? { mcuBatteryResistanceMOhm: current.mcuBatteryResistanceMOhm }
        : {}),
    ...(current.oscilloscope || patch.oscilloscope
      ? {
          oscilloscope: {
            ...current.oscilloscope,
            ...patch.oscilloscope,
          },
        }
      : {}),
    ...(current.algorithmPeripherals || patch.algorithmPeripherals
      ? {
          algorithmPeripherals: {
            ...current.algorithmPeripherals,
            ...patch.algorithmPeripherals,
          },
        }
      : {}),
  };

  const sanitized = sanitizePreferencesRecord(mergedRaw);
  const store = resolveDefaultStorage(storage);
  if (store) {
    try {
      store.setItem(USER_PREFERENCES_STORAGE_KEY, JSON.stringify(sanitized));
    } catch {
      // Ignore storage quota or private-mode security errors
    }
  }
  return sanitized;
}

/**
 * Removes unified Tier-2 preferences from `localStorage`.
 */
export function clearUserPreferences(storage?: StorageLike | null): void {
  const store = resolveDefaultStorage(storage);
  if (!store) return;
  try {
    store.removeItem(USER_PREFERENCES_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors
  }
}

export function resolveHydratedRenderQuality(
  saved?: Partial<RenderQualityConfig>,
): RenderQualityConfig {
  return {
    ...DEFAULT_RENDER_QUALITY,
    ...saved,
    mainImaging: {
      ...DEFAULT_RENDER_QUALITY.mainImaging,
      ...saved?.mainImaging,
    },
    aimbotImaging: {
      ...DEFAULT_RENDER_QUALITY.aimbotImaging,
      ...saved?.aimbotImaging,
    },
  };
}

export function resolveHydratedKeyBindings(
  saved?: Partial<NativeKeyBindingsConfig>,
): NativeKeyBindingsConfig {
  return {
    ...NATIVE_KEY_BINDINGS,
    ...saved,
  };
}

export function resolveHydratedDirectParams(
  saved?: Partial<RobotParameters>,
): RobotParameters {
  return {
    ...DEFAULT_ROBOT_PARAMETERS,
    ...saved,
  };
}

export interface HydratedAlgorithmPeripheralsPrefs {
  cdcSerialEnabled: boolean;
  cameraEnabled: boolean;
  mid360UdpEnabled: boolean;
  cameraMode?: 'uvc-mjpeg' | 'hikvision-u3v';
  cameraWidth?: number;
  cameraHeight?: number;
  cameraFps?: number;
  selectedWslDistro?: string;
}

/**
 * Resolves persisted algorithm peripheral switches & settings.
 * All 3 switches strictly default to OFF (`false`) when no prior user setting exists.
 */
export function resolveHydratedAlgorithmPeripherals(
  saved?: PersistedAlgorithmPeripheralsPrefs,
): HydratedAlgorithmPeripheralsPrefs {
  return {
    cdcSerialEnabled: saved?.cdcSerialEnabled ?? false,
    cameraEnabled: saved?.cameraEnabled ?? false,
    mid360UdpEnabled: saved?.mid360UdpEnabled ?? false,
    ...(saved?.cameraMode !== undefined ? { cameraMode: saved.cameraMode } : {}),
    ...(saved?.cameraWidth !== undefined ? { cameraWidth: saved.cameraWidth } : {}),
    ...(saved?.cameraHeight !== undefined ? { cameraHeight: saved.cameraHeight } : {}),
    ...(saved?.cameraFps !== undefined ? { cameraFps: saved.cameraFps } : {}),
    ...(saved?.selectedWslDistro !== undefined ? { selectedWslDistro: saved.selectedWslDistro } : {}),
  };
}
