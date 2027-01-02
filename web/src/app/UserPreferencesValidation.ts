import {
  DEFAULT_RENDER_QUALITY,
  isNativeAdapterId,
  NATIVE_KEY_BINDINGS,
  normalizeRoomName,
  type CameraImagingPreset,
  type IspProfile,
  type NativeKeyBindingsConfig,
  type QualityPreset,
  type RenderBackendId,
  type RenderQualityConfig,
  type RobotActionKeyBindingsMap,
} from '@/contracts';
import { isEnginePort } from '@/net/EngineHttpClient';
import {
  type AutoAimMode,
  type ChassisPriority,
  type RobotParameters,
  type WeaponPriority,
} from '@/sim/types';

import type {
  PersistedAlgorithmPeripheralsPrefs,
  PersistedOscilloscopeChannel,
  PersistedOscilloscopePrefs,
  PersistedPlayerPrefs,
  PersistedPlayerUiPrefs,
  UserPreferencesV1,
} from './UserPreferencesStore';

const VALID_QUALITY_PRESETS = new Set<QualityPreset>(['low', 'medium', 'high', 'ultra']);
const VALID_ISP_PROFILES = new Set<IspProfile>(['clean', 'fpv-link', 'hikvision-low-exp']);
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
  const bloom = asBoolean(raw.bloom);
  if (bloom !== undefined) out.bloom = bloom;
  const rayTracing = asBoolean(raw.rayTracing);
  if (rayTracing !== undefined) out.rayTracing = rayTracing;

  const maxFps = clampInt(raw.maxFps, 0, 360);
  if (maxFps !== undefined) out.maxFps = maxFps;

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

function sanitizeRobotActionKeyBindings(raw: unknown): RobotActionKeyBindingsMap | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: RobotActionKeyBindingsMap = {};
  for (const [profileId, entry] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profileId) || !isPlainObject(entry)) continue;
    const actions: Record<string, string> = {};
    for (const [actionId, code] of Object.entries(entry)) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(actionId)) continue;
      if (typeof code === 'string' && /^[A-Za-z0-9]{1,32}$/.test(code.trim())) {
        actions[actionId] = code.trim();
      }
    }
    if (Object.keys(actions).length > 0) out[profileId] = actions;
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

  if (raw.superCapEnabled !== undefined) out.superCapEnabled = true;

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

export function sanitizePreferencesRecord(raw: unknown): UserPreferencesV1 {
  const out: UserPreferencesV1 = { version: 1 };
  if (!isPlainObject(raw)) return out;

  if (isEnginePort(raw.engineLoopbackPort)) {
    out.engineLoopbackPort = raw.engineLoopbackPort;
    if (raw.engineProtocolRegistered === true) out.engineProtocolRegistered = true;
  }
  if (typeof raw.roomName === 'string') {
    const roomName = normalizeRoomName(raw.roomName);
    if (roomName) out.roomName = roomName;
  }

  const renderQuality = sanitizeRenderQuality(raw.renderQuality);
  if (renderQuality) out.renderQuality = renderQuality;
  const mobileRenderQuality = sanitizeRenderQuality(raw.mobileRenderQuality);
  if (mobileRenderQuality) out.mobileRenderQuality = mobileRenderQuality;

  const rawBackendId = raw.activeRenderBackendId;
  if (
    typeof rawBackendId === 'string' &&
    VALID_RENDER_BACKENDS.has(rawBackendId as RenderBackendId)
  ) {
    out.activeRenderBackendId = rawBackendId as RenderBackendId;
  }

  const keyBindings = sanitizeKeyBindings(raw.keyBindings);
  if (keyBindings) out.keyBindings = keyBindings;

  const robotActionKeyBindings = sanitizeRobotActionKeyBindings(raw.robotActionKeyBindings);
  if (robotActionKeyBindings) out.robotActionKeyBindings = robotActionKeyBindings;

  const playerPrefs = sanitizePlayerPrefs(raw.playerPrefs);
  if (playerPrefs) out.playerPrefs = playerPrefs;

  const directControlParams = sanitizeDirectControlParams(raw.directControlParams);
  if (directControlParams) out.directControlParams = directControlParams;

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
