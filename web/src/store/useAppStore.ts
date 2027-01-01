import { create } from 'zustand';
import type { AppStoreState } from './appState';
import { createInitialDataState } from './initialState';
import { createNavigationActions } from './navigationActions';
import { createEngineActions } from './engineActions';
import { createRenderActions } from './renderActions';
import { createSelectionActions } from './selectionActions';
import { createTelemetryActions } from './telemetryActions';
import { createRoomActions } from './roomActions';
import { createPreferenceActions } from './preferenceActions';
import { createNotificationActions } from './notificationActions';

export type { AppStoreState, OpenOverlaysState, PendingIdentityAction } from './appState';
export { DEFAULT_MCU_RUNTIME } from './types';
export { createInitialDataState, readHydratedSessionInitials } from './initialState';
export { MAX_OSCILLOSCOPE_SAMPLES } from './telemetryActions';

export const useAppStore = create<AppStoreState>((set, get) => ({
  ...createInitialDataState(true),
  ...createNavigationActions(set, get),
  ...createEngineActions(set, get),
  ...createRenderActions(set, get),
  ...createSelectionActions(set, get),
  ...createTelemetryActions(set, get),
  ...createRoomActions(set, get),
  ...createPreferenceActions(set, get),
  ...createNotificationActions(set, get),
  resetStore: () => set(createInitialDataState()),
}));
