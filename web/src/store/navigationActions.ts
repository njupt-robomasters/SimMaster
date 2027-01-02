import type { CameraMode } from '@/contracts';
import type { BootRestoreDecision } from '@/contracts/SessionPersistenceTypes';
import { logUserAction } from '@/logging';
import {
  LANGUAGE_STORAGE_KEY,
  resolveLanguagePreference,
  setActiveRuntimeLanguage,
  type LanguagePreference,
  type SupportedLanguage,
} from '@/i18n';
import {
  DEFAULT_MCU_RUNTIME,
  type AppScreen,
  type OverlayId,
  type SettingsOverlayMode,
  type SettingsTabId,
  type SystemPreferencesTabId,
} from './types';
import type { AppStoreData, CreateActions, PendingIdentityAction } from './appState';
import { INITIAL_OVERLAYS } from './initialState';

export interface NavigationActions {
  setScreen: (screen: AppScreen) => void;
  openOverlay: (overlay: OverlayId) => void;
  closeOverlay: (overlay: OverlayId) => void;
  toggleOverlay: (overlay: OverlayId) => void;
  closeAllOverlays: () => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  setSystemPreferencesTab: (tab: SystemPreferencesTabId) => void;
  setSettingsOverlayMode: (mode: SettingsOverlayMode) => void;
  openSystemPreferences: (tab?: SystemPreferencesTabId) => void;
  openArenaEscModal: () => void;
  setCameraMode: (mode: CameraMode) => void;
  setBootDecision: (decision: BootRestoreDecision | null) => void;
  enterMultiplayer: () => void;
  requestIdentityThen: (action: PendingIdentityAction) => void;
  consumePendingIdentityAction: () => PendingIdentityAction | null;
  setDesktopSystemUsername: (username: string | null) => void;

  setLanguage: (language: LanguagePreference) => void;
  toggleLanguage: () => void;
}

function overlayPatch(state: AppStoreData, overlay: OverlayId, open: boolean): Partial<AppStoreData> {
  const needsSeat = overlay === 'oscilloscope' || overlay === 'positionIndicators' || overlay === 'vt13';
  if (open && needsSeat && (state.handheld || state.selectedTeam === 'spectator' || state.selectedRobotId <= 0)) return {};
  return {
    openOverlays: { ...state.openOverlays, [overlay]: open },
    ...(open && overlay === 'settings'
      ? { settingsOverlayMode: state.screen === 'arena' ? 'esc-confirm' : 'system-preferences' }
      : {}),
  };
}

export const createNavigationActions: CreateActions<NavigationActions> = (set, get) => ({
  setScreen: (screen) => {
    const prevScreen = get().screen;
    if (screen === prevScreen) return;
    set((s) => {
      if (screen === s.screen) return {};
      const leavingArena = s.screen === 'arena' && screen !== 'arena';
      const cleanedOverlays = leavingArena
        ? {
            openOverlays: {
              ...s.openOverlays,
              oscilloscope: false,
              positionIndicators: false,
              vt13: false,
              playerSettings: false,
              touchEditor: false,
            },
          }
        : {};
      if (s.controlSource === 'mcu') {
        if (screen !== 'arena') {
          return {
            screen,
            ...cleanedOverlays,
            mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase: 'idle' },
            mcuBoards: s.mcuBoards.map((b) => ({ ...b, running: false, simSpeedRatio: 0 })),
          };
        }
        if (s.selectedTeam !== 'spectator' && s.selectedRobotId > 0) {
          return {
            screen,
            mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase: 'starting' },
            perfStats: {
              ...s.perfStats,
              localRobotTimeScale: 0,
              isLocalSlowdownActive: false,
            },
            mcuBoards: s.mcuBoards.map((b) => ({ ...b, running: false, simSpeedRatio: 0 })),
          };
        }
      }
      return { screen, ...cleanedOverlays };
    });
    logUserAction('screen.navigate', { from: prevScreen, to: screen });
  },

  openOverlay: (overlay) => set((s) => overlayPatch(s, overlay, true)),

  closeOverlay: (overlay) =>
    set((s) => ({
      openOverlays: { ...s.openOverlays, [overlay]: false },
      pendingIdentityAction: overlay === 'identityModal' ? null : s.pendingIdentityAction,
    })),

  toggleOverlay: (overlay) => set((s) => overlayPatch(s, overlay, !s.openOverlays[overlay])),

  closeAllOverlays: () =>
    set({
      openOverlays: { ...INITIAL_OVERLAYS },
      pendingIdentityAction: null,
    }),

  setSettingsTab: (settingsTab) => set({ settingsTab }),
  setSystemPreferencesTab: (systemPreferencesTab) => set({ systemPreferencesTab }),
  setSettingsOverlayMode: (settingsOverlayMode) => set({ settingsOverlayMode }),
  openSystemPreferences: (tab = 'general') =>
    set((s) => ({
      settingsTab: 'system',
      systemPreferencesTab: tab,
      settingsOverlayMode: 'system-preferences',
      openOverlays: { ...s.openOverlays, settings: true },
    })),
  openArenaEscModal: () =>
    set((s) => ({
      settingsOverlayMode: 'esc-confirm',
      openOverlays: { ...s.openOverlays, settings: true },
    })),
  setCameraMode: (cameraMode) => set({ cameraMode }),
  setBootDecision: (bootDecision) => set({ bootDecision }),

  enterMultiplayer: () => {
    const state = get();
    const targetScreen = state.currentRoom ? 'arena' : 'lobby';
    // Route through `setScreen` so arena overlays and MCU runtime state reset consistently.
    state.setScreen(targetScreen);
  },

  requestIdentityThen: (action) => {
    const current = get().identity;
    if (current) {
      void action(current);
      return;
    }
    set((s) => ({
      pendingIdentityAction: action,
      openOverlays: { ...s.openOverlays, identityModal: true },
    }));
  },

  consumePendingIdentityAction: () => {
    const action = get().pendingIdentityAction;
    if (!action) return null;
    set((s) => ({
      pendingIdentityAction: null,
      openOverlays: { ...s.openOverlays, identityModal: false },
    }));
    return action;
  },

  setDesktopSystemUsername: (username) => {
    const normalized = typeof username === 'string' ? username.trim() : '';
    set({ desktopSystemUsername: normalized.length > 0 ? normalized : null });
  },

  setLanguage: (language) => {
    setActiveRuntimeLanguage(language);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
      } catch { /* intentionally ignored: storage errors */ }
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = resolveLanguagePreference(language);
    }
    set({ language });
    get().commands.syncLanguage?.(language);
  },

  toggleLanguage: () => {
    const resolved = resolveLanguagePreference(get().language);
    const next: SupportedLanguage = resolved === 'zh-CN' ? 'en-US' : 'zh-CN';
    get().setLanguage(next);
  },
});
