import {
  DEFAULT_RENDER_QUALITY,
  NATIVE_KEY_BINDINGS,
  type NativeKeyBindingsConfig,
  type RenderBackendId,
  type RenderQualityConfig,
  type RobotActionKeyBindingsMap,
} from '@/contracts';
import {
  DEFAULT_ROBOT_PARAMETERS,
  type AutoAimMode,
  type ChassisPriority,
  type RobotParameters,
  type WeaponPriority,
} from '@/sim/types';
import { sanitizePreferencesRecord } from './UserPreferencesValidation';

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

export interface UserPreferencesV1 extends UserPreferencesPatch {
  version: 1;
}

export interface UserPreferencesPatch {
  roomName?: string;
  engineProtocolRegistered?: boolean;
  engineLoopbackPort?: number;
  renderQuality?: Partial<RenderQualityConfig>;
  mobileRenderQuality?: Partial<RenderQualityConfig>;
  activeRenderBackendId?: RenderBackendId;
  keyBindings?: Partial<NativeKeyBindingsConfig>;
  robotActionKeyBindings?: RobotActionKeyBindingsMap;
  playerPrefs?: PersistedPlayerPrefs;
  directControlParams?: Partial<RobotParameters>;
  mcuSupplyVoltageV?: number;
  mcuBatteryResistanceMOhm?: number;
  oscilloscope?: PersistedOscilloscopePrefs;
  algorithmPeripherals?: PersistedAlgorithmPeripheralsPrefs;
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

const preferenceListeners = new Set<() => void>();

export function subscribeUserPreferences(listener: () => void): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

function notifyUserPreferencesChanged(): void {
  for (const listener of preferenceListeners) listener();
}

export function resolveCurrentAutoAimMode(storage?: StorageLike | null): AutoAimMode {
  const prefs = readUserPreferences(storage);
  return (
    prefs.directControlParams?.autoAimMode ??
    prefs.playerPrefs?.autoAimMode ??
    DEFAULT_ROBOT_PARAMETERS.autoAimMode
  );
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

function mergeQuality(current?: Partial<RenderQualityConfig>, patch?: Partial<RenderQualityConfig>) {
  if (!current && !patch) return undefined;
  const merged = { ...current, ...patch };
  if (current?.mainImaging || patch?.mainImaging) {
    merged.mainImaging = { ...DEFAULT_RENDER_QUALITY.mainImaging, ...current?.mainImaging, ...patch?.mainImaging };
  }
  if (current?.aimbotImaging || patch?.aimbotImaging) {
    merged.aimbotImaging = { ...DEFAULT_RENDER_QUALITY.aimbotImaging, ...current?.aimbotImaging, ...patch?.aimbotImaging };
  }
  return merged;
}

/** Deep-merge, validate and persist preferences for the current browser. */
export function patchUserPreferences(
  patch: UserPreferencesPatch,
  storage?: StorageLike | null,
): UserPreferencesV1 {
  const current = readUserPreferences(storage);
  const mergedRaw: UserPreferencesV1 = {
    version: 1,
    roomName: patch.roomName ?? current.roomName,
    renderQuality: mergeQuality(current.renderQuality, patch.renderQuality),
    mobileRenderQuality: mergeQuality(current.mobileRenderQuality, patch.mobileRenderQuality),
    ...(patch.activeRenderBackendId !== undefined
      ? { activeRenderBackendId: patch.activeRenderBackendId }
      : current.activeRenderBackendId !== undefined
        ? { activeRenderBackendId: current.activeRenderBackendId }
        : {}),
    engineProtocolRegistered: patch.engineProtocolRegistered ?? current.engineProtocolRegistered,
    engineLoopbackPort: patch.engineLoopbackPort ?? current.engineLoopbackPort,
    ...(current.keyBindings || patch.keyBindings
      ? { keyBindings: { ...current.keyBindings, ...patch.keyBindings } }
      : {}),
    ...(current.robotActionKeyBindings || patch.robotActionKeyBindings
      ? {
          robotActionKeyBindings: mergeRobotActionKeyBindings(
            current.robotActionKeyBindings,
            patch.robotActionKeyBindings,
          ),
        }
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
  if (storage === undefined) notifyUserPreferencesChanged();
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
  if (storage === undefined) notifyUserPreferencesChanged();
}

/** Start with small render targets before the first viewport is created. Explicit settings win. */
export function displayRenderQuality(handheld: boolean, prefs?: UserPreferencesPatch, dpr = globalThis.devicePixelRatio || 1) {
  if (!handheld) return resolveHydratedRenderQuality(prefs?.renderQuality);
  return resolveHydratedRenderQuality({
    preset: 'low',
    renderScale: dpr > 2 ? 0.5 : dpr > 1.5 ? 0.75 : 1,
    shadows: false,
    msaa: false,
    planarReflections: false,
    bloom: false,
    ...prefs?.mobileRenderQuality,
  });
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

export function resolveHydratedRobotActionKeyBindings(
  saved?: RobotActionKeyBindingsMap,
): RobotActionKeyBindingsMap {
  if (!saved) return {};
  const out: RobotActionKeyBindingsMap = {};
  for (const [profileId, map] of Object.entries(saved)) {
    if (map && Object.keys(map).length > 0) {
      out[profileId] = { ...map };
    }
  }
  return out;
}

function mergeRobotActionKeyBindings(
  current?: RobotActionKeyBindingsMap,
  patch?: RobotActionKeyBindingsMap,
): RobotActionKeyBindingsMap | undefined {
  if (!patch) return current;
  const out: RobotActionKeyBindingsMap = {};
  if (current) {
    for (const [profileId, map] of Object.entries(current)) {
      if (Object.keys(map).length > 0) out[profileId] = { ...map };
    }
  }
  for (const [profileId, map] of Object.entries(patch)) {
    if (!map || Object.keys(map).length === 0) {
      delete out[profileId];
    } else {
      out[profileId] = { ...map };
    }
  }
  return out;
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
