import { ownsResumeSession, isReloadNavigation, RESUME_STORAGE_KEY, SESSION_STORAGE_KEY } from './SessionTab';
export { detectNavigationType, isReloadNavigation, RESUME_STORAGE_KEY, SESSION_STORAGE_KEY } from './SessionTab';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import { readSeatVehicles } from '@/sim/seatVehicles';
import type {
  ArenaId,
  CameraMode,
  ControlSource,
  TeamSide,
  VenueId,
} from '@/contracts';
import type {
  AppScreen,
  LoadPersistedSessionOptions,
  PersistedBuildStamp,
  PersistedScreen,
  PersistedSessionState,
  SessionStorageAdapter,
  StorageLike,
} from '@/contracts/SessionPersistenceTypes';

export type {
  AppScreen,
  BootRestoreDecision,
  EvaluateBootRestoreOptions,
  LoadPersistedSessionOptions,
  PersistedBuildStamp,
  PersistedScreen,
  PersistedSessionSnapshot,
  PersistedSessionState,
  SessionNavigationType,
  SessionStorageAdapter,
  StorageLike,
} from '@/contracts/SessionPersistenceTypes';

import { DEFAULT_SESSION_MAX_AGE_MS, isExpiredSession } from './SessionRestorePolicy';
export {
  computeManifestHash, evaluateBootRestore, getRequiredBundleIdsForSession, DEFAULT_SESSION_MAX_AGE_MS,
} from './SessionRestorePolicy';

export const BUILD_STAMP_STORAGE_KEY = 'SIMMASTER_BUILD_STAMP_V1';

const VALID_SCREENS = new Set<string>(['menu', 'solo', 'lobby', 'room', 'arena']);
const VALID_ARENAS = new Set<string>(['lab_flat', 'rmul2027_1v1', 'rmul2027_3v3', 'rmuc2027_7v7']);
const VALID_VENUES = new Set<string>(['default_studio', 'none']);
const VALID_TEAMS = new Set<string>(['red', 'blue', 'spectator']);
const VALID_CONTROL_SOURCES = new Set<string>(['direct', 'mcu']);
const VALID_CAMERA_MODES = new Set<number>([1, 2, 3, 4, 5]);

export function toPersistedScreen(screen: AppScreen): PersistedScreen {
  return screen === 'solo-setup' ? 'solo' : screen;
}

export function fromPersistedScreen(screen: PersistedScreen): AppScreen {
  return screen === 'solo' ? 'solo-setup' : screen;
}

/**
 * Strictly parses and validates a serialized `PersistedSessionState` JSON payload.
 * Returns `null` on corrupted JSON, wrong schema version, or invalid enum values.
 */
export function parsePersistedSession(raw: string | null | undefined): PersistedSessionState | null {
  if (!raw || typeof raw !== 'string') return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;

  if (r.schemaVersion !== 2) return null;
  if (typeof r.appVersion !== 'string' || r.appVersion.trim().length === 0) return null;
  if (typeof r.manifestHash !== 'string' || r.manifestHash.trim().length === 0) return null;
  if (typeof r.savedAtMs !== 'number' || !Number.isFinite(r.savedAtMs) || r.savedAtMs <= 0) return null;
  if (typeof r.screen !== 'string' || !VALID_SCREENS.has(r.screen)) return null;
  if (typeof r.arenaId !== 'string' || !VALID_ARENAS.has(r.arenaId)) return null;
  if (typeof r.venueId !== 'string' || !VALID_VENUES.has(r.venueId)) return null;
  if (typeof r.selectedProfileId !== 'string' || r.selectedProfileId.trim().length === 0) return null;
  if (typeof r.selectedTeam !== 'string' || !VALID_TEAMS.has(r.selectedTeam)) return null;
  if (typeof r.selectedRobotId !== 'number' || !Number.isInteger(r.selectedRobotId) || r.selectedRobotId < 0) {
    return null;
  }
  if (typeof r.controlSource !== 'string' || !VALID_CONTROL_SOURCES.has(r.controlSource)) return null;
  if (typeof r.cameraMode !== 'number' || !VALID_CAMERA_MODES.has(r.cameraMode)) return null;
  if (typeof r.hadCompletedInitialLoad !== 'boolean') return null;

  const state: PersistedSessionState = {
    schemaVersion: 2,
    appVersion: r.appVersion,
    manifestHash: r.manifestHash,
    savedAtMs: r.savedAtMs,
    screen: r.screen as PersistedScreen,
    arenaId: r.arenaId as ArenaId,
    venueId: r.venueId as VenueId,
    selectedProfileId: r.selectedProfileId,
    selectedTeam: r.selectedTeam as TeamSide,
    selectedRobotId: r.selectedRobotId,
    controlSource: r.controlSource as ControlSource,
    cameraMode: r.cameraMode as CameraMode,
    hadCompletedInitialLoad: r.hadCompletedInitialLoad,
  };

  if (state.selectedRobotId > 0 && !isRobotSeatAvailableInArena(state.arenaId, state.selectedRobotId)) {
    state.selectedTeam = 'spectator';
    state.selectedRobotId = 0;
    state.controlSource = 'direct';
    state.cameraMode = 3;
  }
  const vehicles = readSeatVehicles(r.slotVehicles);
  if (!r.roomCode && Object.keys(vehicles).length) {
    state.slotVehicles = vehicles;
    if (state.selectedTeam !== 'spectator' && vehicles[state.selectedRobotId]) {
      state.selectedProfileId = vehicles[state.selectedRobotId];
    }
  }
  if (typeof r.lastRobotId === 'number' && isRobotSeatAvailableInArena(state.arenaId, r.lastRobotId)) {
    state.lastRobotId = r.lastRobotId;
  }
  if (r.roomCode !== undefined) {
    if (typeof r.roomCode !== 'string' || !/^\d{6}$/.test(r.roomCode) ||
        typeof r.pwdHash !== 'string' || (r.pwdHash !== '' && !/^[a-f0-9]{64}$/.test(r.pwdHash))) return null;
    state.roomCode = r.roomCode;
    state.pwdHash = r.pwdHash;
  }
  if (typeof r.buildVersion === 'string' && r.buildVersion.trim().length > 0) {
    state.buildVersion = r.buildVersion.trim();
  }

  return state;
}

/**
 * Strictly parses a `PersistedBuildStamp` JSON payload stored in `localStorage`.
 */
export function parseBuildStamp(raw: string | null | undefined): PersistedBuildStamp | null {
  if (!raw || typeof raw !== 'string') return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;
  if (r.schemaVersion !== 1) return null;
  if (typeof r.buildVersion !== 'string' || r.buildVersion.trim().length === 0) return null;
  if (typeof r.appVersion !== 'string' || r.appVersion.trim().length === 0) return null;
  if (typeof r.manifestHash !== 'string') return null;
  if (typeof r.savedAtMs !== 'number' || !Number.isFinite(r.savedAtMs) || r.savedAtMs <= 0) return null;
  return {
    schemaVersion: 1,
    buildVersion: r.buildVersion.trim(),
    appVersion: r.appVersion.trim(),
    manifestHash: r.manifestHash,
    savedAtMs: r.savedAtMs,
  };
}

function resolveStorages(adapter?: SessionStorageAdapter): {
  local: StorageLike | null;
  session: StorageLike | null;
} {
  if (adapter) {
    return {
      local: adapter.local ?? null,
      session: adapter.session ?? null,
    };
  }
  if (typeof window === 'undefined') {
    return { local: null, session: null };
  }
  let local: StorageLike | null = null;
  let session: StorageLike | null = null;
  try {
    local = window.localStorage;
  } catch {
    local = null;
  }
  try {
    session = window.sessionStorage;
  } catch {
    session = null;
  }
  return { local, session };
}

/**
 * Persists the lightweight build/manifest fingerprint to `localStorage` (ZERO screen/match state)
 * so new tabs launched after a rebuild can trigger silent clean-slate cache invalidation.
 */
export function saveBuildStamp(
  stamp: PersistedBuildStamp,
  adapter?: SessionStorageAdapter,
): boolean {
  const { local } = resolveStorages(adapter);
  if (!local) return false;
  try {
    local.setItem(BUILD_STAMP_STORAGE_KEY, JSON.stringify(stamp));
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the persisted cross-visit build/manifest fingerprint from `localStorage`.
 */
export function loadBuildStamp(adapter?: SessionStorageAdapter): PersistedBuildStamp | null {
  const { local } = resolveStorages(adapter);
  if (!local) return null;
  try {
    return parseBuildStamp(local.getItem(BUILD_STAMP_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * Removes the persisted build/manifest fingerprint from `localStorage`.
 */
export function clearBuildStamp(adapter?: SessionStorageAdapter): void {
  const { local } = resolveStorages(adapter);
  try {
    local?.removeItem(BUILD_STAMP_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
}

function removeVisitRecords(local: StorageLike | null): void {
  try {
    local?.removeItem(RESUME_STORAGE_KEY);
    local?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // A storage-restricted page can still use the active tab's sessionStorage.
  }
}

/** Reload state has the lifetime of this tab, never that of the browser profile. */
export function savePersistedSession(state: PersistedSessionState, adapter?: SessionStorageAdapter): boolean {
  const { session } = resolveStorages(adapter);
  if (!session || !ownsResumeSession()) return false;
  try {
    session.setItem(SESSION_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

function readTabSession(session: StorageLike | null): PersistedSessionState | null {
  try {
    return parsePersistedSession(session?.getItem(SESSION_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function currentTabLastRobotId(): number | undefined {
  return readTabSession(resolveStorages().session)?.lastRobotId;
}

export function loadPersistedSession(
  adapter?: SessionStorageAdapter,
  options?: LoadPersistedSessionOptions,
): PersistedSessionState | null {
  const { local, session } = resolveStorages(adapter);
  removeVisitRecords(local);
  if (!ownsResumeSession() || !isReloadNavigation(options?.navigationType)) return null;
  return readTabSession(session);
}

/**
 * Synchronously read a fresh, completed visit for initial store and simulation hydration.
 */
export function loadFreshPersistedSession(
  adapter?: SessionStorageAdapter,
  options?: LoadPersistedSessionOptions & { nowMs?: number; maxAgeMs?: number },
): PersistedSessionState | null {
  const persisted = loadPersistedSession(adapter, options);
  if (!persisted || !persisted.hadCompletedInitialLoad) return null;
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
  return isExpiredSession(persisted.savedAtMs, nowMs, maxAgeMs) ? null : persisted;
}

/**
 * Clear the current tab and any old profile-scoped room state.
 */
export function clearPersistedSession(adapter?: SessionStorageAdapter): void {
  const { local, session } = resolveStorages(adapter);
  try {
    session?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
  removeVisitRecords(local);
}

/**
 * Attaches an automatic change-keyed persistence writer to any store subscription
 * without coupling `SessionPersistence` to `useAppStore`.
 */
export function attachSessionPersistence(
  readSnapshot: () => { key: string; state: PersistedSessionState },
  subscribe: (listener: () => void) => () => void,
  adapter?: SessionStorageAdapter,
): () => void {
  let lastKey = '';
  const flush = () => {
    const { key, state } = readSnapshot();
    if (key === lastKey) return;
    lastKey = key;
    savePersistedSession(state, adapter);
  };
  flush();
  return subscribe(flush);
}
