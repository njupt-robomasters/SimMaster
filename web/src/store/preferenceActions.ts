import {
  NATIVE_KEY_BINDINGS,
  resolveRobotActionKeyCode,
  type AssetCacheSummary,
  type LogLevel,
  type LogStorageStats,
  type NativeKeyBindingsConfig,
  type RobotActionKeyBindingsMap,
} from '@/contracts';
import { patchUserPreferences } from '@/app/UserPreferencesStore';
import {
  clearAllWebCachesPreservingIdentity,
  type ClearWebCachesOptions,
  type ClearWebCachesResult,
} from '@/identity';
import { audioManager } from '@/audio';
import { logUserAction } from '@/logging';
import type { AudioConfig, Vt13ControlState } from './types';
import type { CreateActions } from './appState';

export interface PreferenceActions {
  setKeyBinding: (
    action: keyof NativeKeyBindingsConfig,
    code: string
  ) => { swappedWith: keyof NativeKeyBindingsConfig | null };
  resetKeyBindings: () => void;
  setRobotActionKeyBinding: (
    profileId: string,
    actionId: string,
    code: string,
  ) => { swappedWith: string | null };
  resetRobotActionKeyBindings: (profileId?: string) => void;
  patchAudioConfig: (patch: Partial<AudioConfig>) => void;
  setLogLevel: (level: LogLevel) => void;
  setLogStats: (stats: LogStorageStats | null) => void;
  setAssetCacheSummary: (summary: AssetCacheSummary | null) => void;
  setPhysicsError: (error: string | null) => void;
  clearNonIdentityWebCaches: (options?: ClearWebCachesOptions) => Promise<ClearWebCachesResult>;
  setVt13State: (state: Vt13ControlState) => void;
  patchVt13State: (patch: Partial<Vt13ControlState>) => void;
}

const KEYBIND_ALIAS_MAP: Partial<
  Record<keyof NativeKeyBindingsConfig, keyof NativeKeyBindingsConfig>
> = {
  spinTop: 'spinTopCcw',
  spinTopCcw: 'spinTop',
  crouchFold: 'fold',
  fold: 'crouchFold',
};

export const createPreferenceActions: CreateActions<PreferenceActions> = (set, get) => ({
  setKeyBinding: (action, code) => {
    const defaults: Partial<Record<keyof NativeKeyBindingsConfig, string>> = NATIVE_KEY_BINDINGS;
    const current: NativeKeyBindingsConfig = { ...NATIVE_KEY_BINDINGS, ...get().keyBindings };
    const prevCode = current[action] ?? defaults[action];
    const actionAlias = KEYBIND_ALIAS_MAP[action];
    const next: NativeKeyBindingsConfig = { ...current, [action]: code };
    if (actionAlias) {
      next[actionAlias] = code;
    }

    let swappedWith: keyof NativeKeyBindingsConfig | null = null;
    if (prevCode && prevCode !== code) {
      for (const key of Object.keys(NATIVE_KEY_BINDINGS) as Array<keyof NativeKeyBindingsConfig>) {
        if (key === action || key === actionAlias) continue;
        const keyCode = current[key] ?? defaults[key];
        if (keyCode === code) {
          next[key] = prevCode;
          const conflictAlias = KEYBIND_ALIAS_MAP[key];
          if (conflictAlias && conflictAlias !== action) {
            next[conflictAlias] = prevCode;
          }
          swappedWith = key;
          break;
        }
      }
    }

    set({ keyBindings: next });
    patchUserPreferences({ keyBindings: next });
    get().commands.syncKeyBindings?.(next);
    return { swappedWith };
  },

  resetKeyBindings: () => {
    const next: NativeKeyBindingsConfig = { ...NATIVE_KEY_BINDINGS };
    set({ keyBindings: next });
    patchUserPreferences({ keyBindings: next });
    get().commands.syncKeyBindings?.(next);
  },

  setRobotActionKeyBinding: (profileId, actionId, code) => {
    const all = { ...get().robotActionKeyBindings };
    const currentForProfile = { ...(all[profileId] ?? {}) };
    const entry = get().robotCatalog.find((r) => r.profileId === profileId);
    const actions = entry?.controllerActions ?? [];
    const targetSpec = actions.find((a) => a.id === actionId);
    const prevCode = targetSpec ? resolveRobotActionKeyCode(targetSpec, currentForProfile) : currentForProfile[actionId];
    let swappedWith: string | null = null;
    if (prevCode && prevCode !== code) {
      for (const other of actions) {
        if (other.id === actionId) continue;
        if (resolveRobotActionKeyCode(other, currentForProfile) === code) {
          currentForProfile[other.id] = prevCode;
          swappedWith = other.id;
          break;
        }
      }
    }
    currentForProfile[actionId] = code;
    const nextMap: RobotActionKeyBindingsMap = { ...all, [profileId]: currentForProfile };
    set({ robotActionKeyBindings: nextMap });
    patchUserPreferences({ robotActionKeyBindings: { [profileId]: currentForProfile } });
    return { swappedWith };
  },

  resetRobotActionKeyBindings: (profileId) => {
    if (profileId) {
      const nextMap = { ...get().robotActionKeyBindings };
      delete nextMap[profileId];
      set({ robotActionKeyBindings: nextMap });
      patchUserPreferences({ robotActionKeyBindings: { [profileId]: {} } });
    } else {
      const patch: RobotActionKeyBindingsMap = {};
      for (const id of Object.keys(get().robotActionKeyBindings)) patch[id] = {};
      set({ robotActionKeyBindings: {} });
      patchUserPreferences({ robotActionKeyBindings: patch });
    }
  },

  patchAudioConfig: (patch) => {
    const next: AudioConfig = { ...get().audioConfig, ...patch };
    set({ audioConfig: next });
    const syncCmd = get().commands.syncAudioConfig;
    if (syncCmd) {
      syncCmd(next);
    } else {
      audioManager.setBgmVolume(next.bgmVolume);
      audioManager.setSfxVolume(next.sfxVolume);
      audioManager.setMuted(!next.enabled);
    }
  },

  setLogLevel: (logLevel) => {
    const prev = get().logLevel;
    set({ logLevel });
    get().commands.setLogLevel?.(logLevel);
    if (prev !== logLevel) {
      logUserAction('logs.level', { from: prev, to: logLevel });
    }
  },

  setLogStats: (logStats) => set({ logStats }),
  setAssetCacheSummary: (assetCacheSummary) => set({ assetCacheSummary }),
  setPhysicsError: (physicsError) => set({ physicsError }),

  clearNonIdentityWebCaches: async (options) => {
    const result = await clearAllWebCachesPreservingIdentity({
      ...options,
      beforeClear: async () => {
        if (options?.beforeClear) {
          await options.beforeClear();
        } else {
          await get().commands.clearAssetCache?.();
        }
      },
    });
    set((s) => ({
      assetCacheSummary: null,
      logStats: null,
      physicsError: null,
      ...(result.desktopResult?.renderStopped
        ? {
            renderStatus: {
              ...s.renderStatus,
              running: false,
              shmName: '',
            },
          }
        : {}),
    }));
    return result;
  },

  setVt13State: (vt13State) => {
    set({ vt13State });
    get().commands.onVt13Input?.(vt13State);
  },

  patchVt13State: (patch) => {
    const next: Vt13ControlState = { ...get().vt13State, ...patch };
    set({ vt13State: next });
    get().commands.onVt13Input?.(next);
  },
});
