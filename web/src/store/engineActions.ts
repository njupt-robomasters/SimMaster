import {
  createInitialDesktopHandoffState,
  DEFAULT_WEB_CAPABILITIES,
  type ControlLeaseState,
  type EngineCapabilities,
  type EngineWelcomePayload,
  type RenderBackendId,
} from '@/contracts';
import { initialWebBackend } from '@/platform/WebGpuRecovery';
import { DEFAULT_MCU_RUNTIME, type DesktopHandoffState, type DesktopUpdateState } from './types';
import type { AppStoreData, CreateActions } from './appState';
import { INITIAL_LEASE, INITIAL_RENDER_STATUS } from './initialState';
import { playerSelectionPatch } from './selectionActions';

export interface EngineActions {
  setCapabilities: (capabilities: EngineCapabilities) => void;
  patchCapabilities: (patch: Partial<EngineCapabilities>) => void;
  setLease: (lease: ControlLeaseState) => void;
  setEngineConnecting: (connecting: boolean) => void;
  setDesktopUpdateState: (state: DesktopUpdateState | null) => void;
  patchDesktopUpdateState: (patch: Partial<DesktopUpdateState>) => void;
  dismissDesktopUpdateBanner: () => void;
  setDesktopHandoffState: (state: DesktopHandoffState) => void;
  resetDesktopHandoff: () => void;
  applyEngineWelcome: (welcome: EngineWelcomePayload) => void;
  clearLocalEngineConnection: () => void;
}

function capabilityPatch(s: AppStoreData, capabilities: EngineCapabilities): Partial<AppStoreData> {
  if (capabilities.availableMcuBackends.length || s.controlSource !== 'mcu') return { capabilities };
  return {
    capabilities,
    ...playerSelectionPatch(s, { team: s.selectedTeam, robotId: s.selectedRobotId, controlSource: 'direct' }),
  };
}

export const createEngineActions: CreateActions<EngineActions> = (set) => ({
  setCapabilities: (capabilities) => set((s) => capabilityPatch(s, capabilities)),

  patchCapabilities: (patch) => set((s) => capabilityPatch(s, { ...s.capabilities, ...patch })),

  setLease: (lease) =>
    set((s) => ({
      lease,
      openOverlays:
        s.capabilities.localEngineConnected && !lease.isSelfActiveController && lease.activeControllerClientId
          ? s.openOverlays
          : { ...s.openOverlays, takeoverPrompt: false },
    })),

  setEngineConnecting: (isEngineConnecting) => set({ isEngineConnecting }),

  setDesktopUpdateState: (desktopUpdateState) => set({ desktopUpdateState }),

  patchDesktopUpdateState: (patch) =>
    set((s) => ({
      desktopUpdateState: s.desktopUpdateState
        ? { ...s.desktopUpdateState, ...patch }
        : null,
    })),

  dismissDesktopUpdateBanner: () =>
    set((s) => ({
      desktopUpdateState: s.desktopUpdateState
        ? { ...s.desktopUpdateState, dismissed: true }
        : null,
    })),

  setDesktopHandoffState: (desktopHandoffState) => set({ desktopHandoffState }),

  resetDesktopHandoff: () =>
    set({ desktopHandoffState: createInitialDesktopHandoffState() }),

  applyEngineWelcome: (welcome) =>
    set((s) => {
      const capabilities = {
        ...welcome.capabilities,
        localEngineConnected: true,
      };
      const normalizedSystemUser =
        typeof welcome.systemUserName === 'string' && welcome.systemUserName.trim().length > 0
          ? welcome.systemUserName.trim()
          : null;
      return {
        ...capabilityPatch(s, capabilities),
        lease: welcome.lease,
        availableGpus: welcome.gpus,
        // Process discovery cannot confirm a frame for this viewport. Never retain launch tickets.
        renderStatus: {
          ...INITIAL_RENDER_STATUS,
          available: welcome.render.available,
          adapterDetails: welcome.render.adapterDetails,
          error: welcome.render.error,
        },
        sensorsStatus: welcome.sensors,
        mcuBoards: welcome.mcuBoards,
        desktopSystemUsername: normalizedSystemUser ?? s.desktopSystemUsername,
        engineOsPlatform: welcome.osPlatform ?? null,
        isEngineConnecting: false,
      };
    }),

  clearLocalEngineConnection: () =>
    set((s) => {
      const webCaps: EngineCapabilities = {
        ...DEFAULT_WEB_CAPABILITIES,
        isElectronShell: s.capabilities.isElectronShell,
        availableRenderBackends: ['three-webgpu', 'three-webgl2'],
      };
      const fallbackBackend: RenderBackendId =
        s.activeRenderBackendId === 'render-shm' ? initialWebBackend() : s.activeRenderBackendId;
      const wasMcu = s.controlSource === 'mcu';
      return {
        capabilities: webCaps,
        lease: { ...INITIAL_LEASE },
        isEngineConnecting: false,
        activeRenderBackendId: fallbackBackend,
        renderStarting: false,
        controlSource: wasMcu ? 'direct' : s.controlSource,
        mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase: 'idle' },
        ...(wasMcu
          ? {
              perfStats: {
                ...s.perfStats,
                localRobotTimeScale: 1,
                isLocalSlowdownActive: false,
                engineBackend: 'mujoco-wasm',
              },
            }
          : {}),
        mcuBoards: [],
        availableGpus: [],
        renderStatus: { ...INITIAL_RENDER_STATUS },
        sensorsStatus: {
          ...s.sensorsStatus,
          enabled: false,
          usbipListening: false,
          cdcSerialEnabled: false,
          cdcSerialAttached: false,
          mid360UdpEnabled: false,
        },
        sensorsPending: {},
        desktopSystemUsername: null,
        engineOsPlatform: null,
      };
    }),
});
