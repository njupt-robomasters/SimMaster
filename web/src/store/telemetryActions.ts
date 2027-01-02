import type {
  MatchSnapshot,
  McuBoardTelemetry,
  OscilloscopeSample,
  RenderStatus,
  SensorsBridgeStatus,
  SimPerformanceStats,
} from '@/contracts';
import {
  DEFAULT_MCU_RUNTIME,
  type McuRuntimePhase,
  type McuRuntimeTelemetry,
  type SensorPendingAction,
  type SensorPeripheralKey,
} from './types';
import type { CreateActions } from './appState';

export interface TelemetryActions {
  setMatchSnapshot: (snapshot: MatchSnapshot | null) => void;
  setPerfStats: (stats: SimPerformanceStats) => void;
  setMcuRuntime: (patch: Partial<McuRuntimeTelemetry>) => void;
  resetMcuRuntime: (phase?: McuRuntimePhase) => void;
  setMcuBoards: (boards: McuBoardTelemetry[]) => void;
  updateMcuBoard: (boardId: string, patch: Partial<McuBoardTelemetry>) => void;
  setSensorsStatus: (status: SensorsBridgeStatus) => void;
  patchSensorsStatus: (patch: Partial<SensorsBridgeStatus>) => void;
  setSensorPending: (key: SensorPeripheralKey, action: SensorPendingAction | null) => void;
  clearSensorsPending: () => void;
  setRenderStatus: (status: RenderStatus) => void;
  pushOscilloscopeSample: (sample: OscilloscopeSample) => void;
  pushOscilloscopeSamples: (samples: readonly OscilloscopeSample[]) => void;
  clearOscilloscopeSamples: () => void;
}

// Include both endpoints of the 60 s diagnostic history on the 100 Hz MCU clock.
export const MAX_OSCILLOSCOPE_SAMPLES = 60 * 100 + 1;

export const createTelemetryActions: CreateActions<TelemetryActions> = (set, get) => ({
  setMatchSnapshot: (matchSnapshot) => set({ matchSnapshot }),
  setPerfStats: (perfStats) => set({ perfStats }),
  setMcuRuntime: (patch) =>
    set((s) => ({
      mcuRuntime: { ...s.mcuRuntime, ...patch },
    })),
  resetMcuRuntime: (phase = 'idle') =>
    set({
      mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase },
    }),
  setMcuBoards: (mcuBoards) => set({ mcuBoards }),

  updateMcuBoard: (boardId, patch) =>
    set((s) => ({
      mcuBoards: s.mcuBoards.map((b) => (b.boardId === boardId ? { ...b, ...patch } : b)),
    })),

  setSensorsStatus: (sensorsStatus) => set({ sensorsStatus }),
  patchSensorsStatus: (patch) =>
    set((s) => {
      const next: SensorsBridgeStatus = { ...s.sensorsStatus, ...patch };
      if (s.sensorsStatus.cameraLiveSettings && patch.cameraLiveSettings === undefined) {
        const live = s.sensorsStatus.cameraLiveSettings;
        const syncLive =
          patch.cameraWidth !== undefined ||
          patch.cameraHeight !== undefined ||
          patch.cameraFps !== undefined ||
          patch.cameraExposureMs !== undefined ||
          patch.cameraGainDb !== undefined;
        if (syncLive) {
          next.cameraLiveSettings = {
            ...live,
            ...(patch.cameraWidth !== undefined ? { width: patch.cameraWidth } : {}),
            ...(patch.cameraHeight !== undefined ? { height: patch.cameraHeight } : {}),
            ...(patch.cameraFps !== undefined ? { frameRate: Math.round(patch.cameraFps) } : {}),
            ...(patch.cameraExposureMs !== undefined ? { exposureUs: patch.cameraExposureMs * 1000 } : {}),
            ...(patch.cameraGainDb !== undefined ? { gainDb: patch.cameraGainDb } : {}),
          };
        }
      }
      return { sensorsStatus: next };
    }),
  setSensorPending: (key, action) =>
    set((s) => {
      if (action === null) {
        if (!(key in s.sensorsPending)) return {};
        const next = { ...s.sensorsPending };
        delete next[key];
        return { sensorsPending: next };
      }
      if (s.sensorsPending[key] === action) return {};
      return { sensorsPending: { ...s.sensorsPending, [key]: action } };
    }),
  clearSensorsPending: () =>
    set((s) => (Object.keys(s.sensorsPending).length === 0 ? {} : { sensorsPending: {} })),

  setRenderStatus: (renderStatus) => set({ renderStatus }),

  pushOscilloscopeSample: (sample) => get().pushOscilloscopeSamples([sample]),
  pushOscilloscopeSamples: (samples) =>
    set((s) => {
      if (samples.length === 0) return s;
      const lastTs = s.oscilloscopeSamples.length > 0
        ? s.oscilloscopeSamples[s.oscilloscopeSamples.length - 1].timestampS
        : 0;
      const reset = samples[0].timestampS < lastTs;
      const next = reset ? [...samples] : s.oscilloscopeSamples;
      if (!reset) {
        for (let i = 0; i < samples.length; i += 1) {
          next.push(samples[i]);
        }
      }
      if (next.length > MAX_OSCILLOSCOPE_SAMPLES) {
        next.splice(0, next.length - MAX_OSCILLOSCOPE_SAMPLES);
      }
      return {
        oscilloscopeSamples: next,
        oscilloscopeRevision: s.oscilloscopeRevision + 1,
      };
    }),

  clearOscilloscopeSamples: () =>
    set((s) => ({
      oscilloscopeSamples: [],
      oscilloscopeRevision: s.oscilloscopeRevision + 1,
    })),
});
