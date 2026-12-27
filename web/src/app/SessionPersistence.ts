import { ownsResumeSession } from './SessionTab';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import { sanitizeStartingFormations } from '@/net/sync/AuthoritativeRoomStore';
import { sanitizeLobbyRules } from '@/net/multiplayer/multiplayerStateSync';
import { readSeatVehicles } from '@/sim/seatVehicles';
import type {
  ArenaId,
  AssetManifest,
  CameraMode,
  ControlSource,
  TeamSide,
  VenueId,
} from '@/contracts';
import type {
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

export const SESSION_STORAGE_KEY = 'SIMMASTER_SESSION_V2';
export const RESUME_STORAGE_KEY = 'SIMMASTER_RESUME_V1';
export const BUILD_STAMP_STORAGE_KEY = 'SIMMASTER_BUILD_STAMP_V1';
export const DEFAULT_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes tolerance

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

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Computes a deterministic lightweight fingerprint of an `AssetManifest`
 * combining `appVersion` + sorted core/arena/robot file SHA-256 hashes.
 */
export function computeManifestHash(manifest: AssetManifest): string {
  const parts: string[] = [
    `schema:${manifest.schemaVersion}`,
    `app:${manifest.appVersion}`,
  ];
  // The scene catalog now lives outside files[] so its content has no separate SHA entry.
  for (const arena of manifest.arenas ?? []) {
    parts.push(JSON.stringify(['arena', arena.id, arena.labelKey, arena.enabled, arena.assetPath]));
  }
  for (const venue of manifest.venues ?? []) {
    parts.push(JSON.stringify(['venue', venue.id, venue.labelKey, venue.assetPath, venue.envPath]));
  }

  const sortedFiles = [...manifest.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sortedFiles) {
    parts.push(`${file.bundleId}|${file.path}|${file.sha256}|${file.sizeBytes}`);
  }

  const payload = parts.join('\n');
  const h1 = fnv1a32(payload, 0x811c9dc5);
  const h2 = fnv1a32(payload, 0x9e3779b9);
  return `mf2-${h1}${h2}`;
}

function resolveTransitiveBundles(manifest: AssetManifest, seedIds: string[]): string[] {
  const result: string[] = [];
  const visited = new Set<string>();

  const visit = (id: string) => {
    if (visited.has(id)) return;
    const bundle = manifest.bundles[id];
    if (!bundle) return;
    visited.add(id);
    for (const dep of bundle.dependencies) {
      visit(dep);
    }
    result.push(id);
  };

  for (const id of seedIds) {
    visit(id);
  }
  return result;
}

/**
 * Returns the minimal bundle IDs that must be cached locally for an instant zero-splash restore.
 */
export function getRequiredBundleIdsForSession(
  manifest: AssetManifest,
  state: Pick<PersistedSessionState, 'screen' | 'arenaId' | 'venueId' | 'selectedProfileId'>,
): string[] {
  const seeds: string[] = [];
  for (const bundle of Object.values(manifest.bundles)) {
    if (bundle.stage === 0) {
      seeds.push(bundle.id);
    }
  }

  const arenaBundle = `arena_${state.arenaId}`;
  if (manifest.bundles[arenaBundle]) {
    seeds.push(arenaBundle);
  }

  if (state.screen === 'arena') {
    if (state.venueId !== 'none') {
      const venueBundle = `venue_${state.venueId}`;
      if (manifest.bundles[venueBundle]) {
        seeds.push(venueBundle);
      }
    }
    const robotBundle = `robot_${state.selectedProfileId}`;
    if (manifest.bundles[robotBundle]) {
      seeds.push(robotBundle);
    }
  }

  return resolveTransitiveBundles(manifest, seeds);
}

function lookupCachedHash(
  map: Record<string, string> | ReadonlyMap<string, string>,
  path: string,
): string | undefined {
  if (map instanceof Map || typeof (map as ReadonlyMap<string, string>).get === 'function') {
    return (map as ReadonlyMap<string, string>).get(path);
  }
  return (map as Record<string, string>)[path];
}

/**
 * Evaluates whether a page boot/refresh can perform an instant zero-splash state restore
 * or must display the Splash loader due to cold visit, version/hash update, expiry, or missing cache.
 */
export function evaluateBootRestore(
  persisted: PersistedSessionState | null | undefined,
  remoteManifest: AssetManifest | null | undefined,
  options: EvaluateBootRestoreOptions & { currentBuildVersion?: string } = {},
): BootRestoreDecision {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
  const manifestHash = remoteManifest
    ? computeManifestHash(remoteManifest)
    : persisted?.manifestHash ?? '';

  // Case 3a: Cold visit / no prior state
  if (!persisted) {
    return {
      mode: 'cold-boot',
      skipSplash: false,
      reason: 'no-prior-state',
      fallbackScreen: 'menu',
      manifestHash,
    };
  }

  // Case 3b: Previous session never finished initial asset load
  if (!persisted.hadCompletedInitialLoad) {
    return {
      mode: 'cold-boot',
      skipSplash: false,
      reason: 'initial-load-incomplete',
      fallbackScreen: 'menu',
      manifestHash,
    };
  }

  // Case 2a: Frontend bundle build version changed -> clean-slate reload from scratch
  const persistedBuildVersion = persisted.buildVersion;
  if (options.currentBuildVersion) {
    const baselineVersion = persistedBuildVersion ?? persisted.appVersion;
    if (baselineVersion !== options.currentBuildVersion) {
      return {
        mode: 'full-reload-updated',
        skipSplash: false,
        reason: 'app-or-assets-updated',
        fallbackScreen: 'menu',
        previousVersion: baselineVersion,
        nextVersion: options.currentBuildVersion,
        manifestHash,
        silent: persisted.screen === 'menu',
      };
    }
  }

  // Case 2b: App version or cloud manifest fingerprint changed -> MUST reload from scratch with Splash
  if (remoteManifest) {
    if (
      persisted.appVersion !== remoteManifest.appVersion ||
      persisted.manifestHash !== manifestHash
    ) {
      return {
        mode: 'full-reload-updated',
        skipSplash: false,
        reason: 'app-or-assets-updated',
        fallbackScreen: 'menu',
        previousVersion: persisted.appVersion,
        nextVersion: remoteManifest.appVersion,
        manifestHash,
        silent: persisted.screen === 'menu',
      };
    }
  }

  // Optional stale expiry (> 24h default) or invalid timestamp
  const ageMs = nowMs - persisted.savedAtMs;
  if (!Number.isFinite(ageMs) || ageMs > maxAgeMs || ageMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    return {
      mode: 'cold-boot',
      skipSplash: false,
      reason: 'expired',
      fallbackScreen: 'menu',
      manifestHash,
    };
  }

  // Explicit cache readiness check
  if (options.cachedBundlesReady === false) {
    return {
      mode: 'cold-boot',
      skipSplash: false,
      reason: 'cache-missing',
      fallbackScreen: 'menu',
      manifestHash,
    };
  }

  // Fine-grained SHA-256 verification of cached required bundles when provided
  if (remoteManifest && options.cachedFileHashes) {
    const requiredBundleSet = new Set(getRequiredBundleIdsForSession(remoteManifest, persisted));
    for (const file of remoteManifest.files) {
      if (!requiredBundleSet.has(file.bundleId)) continue;
      const cachedSha = lookupCachedHash(options.cachedFileHashes, file.path);
      if (!cachedSha) {
        return {
          mode: 'cold-boot',
          skipSplash: false,
          reason: 'cache-missing',
          fallbackScreen: 'menu',
          manifestHash,
        };
      }
      if (cachedSha !== file.sha256) {
        return {
          mode: 'full-reload-updated',
          skipSplash: false,
          reason: 'app-or-assets-updated',
          fallbackScreen: 'menu',
          previousVersion: persisted.appVersion,
          nextVersion: remoteManifest.appVersion,
          manifestHash,
          silent: persisted.screen === 'menu',
        };
      }
    }
  }

  // Case 1: Cache Hit & Version Unchanged -> Zero-Splash Instant Restore!
  return {
    mode: 'instant-restore',
    skipSplash: true,
    targetState: { ...persisted },
    manifestHash,
  };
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
  if (typeof r.roomCode === 'string' && /^\d{6}$/.test(r.roomCode)) {
    state.roomCode = r.roomCode;
    if (typeof r.roomId === 'string' && r.roomId.length > 0) state.roomId = r.roomId;
    if (typeof r.roomPlayerId === 'string' && r.roomPlayerId) state.roomPlayerId = r.roomPlayerId;
    if (typeof r.hasPassword === 'boolean') state.hasPassword = r.hasPassword;
  }
  if (typeof r.roomName === 'string' && r.roomName.length > 0) {
    state.roomName = r.roomName;
  }
  if (r.wasRoomOwner === true) {
    // An incomplete owner record must never recreate a protected room as an open one.
    if (!state.roomCode || !state.roomId || state.roomId === 'room_' + state.roomCode ||
        !state.roomName || !state.roomPlayerId || state.hasPassword === undefined ||
        typeof r.wasSoloOwner !== 'boolean' || typeof r.allowJoin !== 'boolean' || typeof r.publicVisible !== 'boolean' ||
        !r.rules || typeof r.rules !== 'object' || Array.isArray(r.rules) ||
        !r.startingFormations || typeof r.startingFormations !== 'object' || Array.isArray(r.startingFormations) ||
        typeof r.authorityEpoch !== 'number' || !Number.isSafeInteger(r.authorityEpoch) || r.authorityEpoch < 1 ||
        typeof r.metaRevision !== 'number' || !Number.isSafeInteger(r.metaRevision) || r.metaRevision < 1 ||
        typeof r.arenaEpoch !== 'number' || !Number.isSafeInteger(r.arenaEpoch) || r.arenaEpoch < 0) return null;
    state.wasRoomOwner = true;
    state.wasSoloOwner = r.wasSoloOwner;
    state.allowJoin = r.allowJoin;
    state.publicVisible = r.publicVisible;
    state.rules = sanitizeLobbyRules(r.rules);
    state.startingFormations = sanitizeStartingFormations(r.startingFormations);
    state.slotVehicles = vehicles;
    state.authorityEpoch = r.authorityEpoch;
    state.metaRevision = r.metaRevision;
    state.arenaEpoch = r.arenaEpoch;
  } else if (r.wasRoomOwner === false) {
    state.wasRoomOwner = false;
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

/**
 * Detects the current browser navigation type using the Navigation Timing Level 2 API.
 * Returns `'unknown'` when unavailable (e.g. SSR or headless jsdom tests).
 */
export function detectNavigationType(): SessionNavigationType {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return 'unknown';
  }
  try {
    const entries = performance.getEntriesByType('navigation');
    if (entries && entries.length > 0) {
      const navType = (entries[0] as PerformanceNavigationTiming).type;
      if (
        navType === 'navigate' ||
        navType === 'reload' ||
        navType === 'back_forward' ||
        navType === 'prerender'
      ) {
        return navType;
      }
    }
  } catch {
    // Ignore unsupported performance entry types
  }
  return 'unknown';
}

/** Distinguish same-tab reload from a cloned sessionStorage snapshot in a new tab. */
export function isReloadNavigation(navigationType?: SessionNavigationType): boolean {
  const resolved = navigationType ?? detectNavigationType();
  return resolved === 'reload' || resolved === 'unknown';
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

/** Each tab writes its own state. Only the primary tab can replace the cross-visit record. */
export function savePersistedSession(
  state: PersistedSessionState,
  adapter?: SessionStorageAdapter,
): boolean {
  const { local, session } = resolveStorages(adapter);
  const serialized = JSON.stringify(state);
  let wrote = false;

  if (session) {
    try {
      session.setItem(SESSION_STORAGE_KEY, serialized);
      wrote = true;
    } catch {
      // Ignore quota / privacy mode errors
    }
  }
  if (local && ownsResumeSession()) {
    try {
      local.setItem(RESUME_STORAGE_KEY, serialized);
      wrote = true;
      local.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }
  return wrote;
}

/** Prefer tab-local navigation, then fall back to the primary tab's last completed visit. */
export function loadPersistedSession(
  adapter?: SessionStorageAdapter,
  options?: LoadPersistedSessionOptions,
): PersistedSessionState | null {
  const primary = ownsResumeSession();
  if ((!primary || options?.requireReloadNavigation) && !isReloadNavigation(options?.navigationType)) return null;
  const { local, session } = resolveStorages(adapter);
  let tab: PersistedSessionState | null = null;
  try {
    tab = parsePersistedSession(session?.getItem(SESSION_STORAGE_KEY));
  } catch {
    // localStorage may still be accessible.
  }
  if (tab) return tab.roomCode && !primary ? null : tab;
  if (!primary || options?.requireReloadNavigation) return null;
  try {
    return parsePersistedSession(local?.getItem(RESUME_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * Synchronously read a fresh, completed visit for initial store and simulation hydration.
 */
export function loadFreshPersistedSession(
  adapter?: SessionStorageAdapter,
  options?: LoadPersistedSessionOptions & { nowMs?: number; maxAgeMs?: number },
): PersistedSessionState | null {
  const persisted = loadPersistedSession(adapter, {
    navigationType: options?.navigationType,
    requireReloadNavigation: options?.requireReloadNavigation,
  });
  if (!persisted || !persisted.hadCompletedInitialLoad) return null;
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
  const ageMs = nowMs - persisted.savedAtMs;
  if (!Number.isFinite(ageMs) || ageMs > maxAgeMs || ageMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    return null;
  }
  return persisted;
}

/**
 * Clear the current tab and its owned cross-visit record.
 */
export function clearPersistedSession(adapter?: SessionStorageAdapter): void {
  const { local, session } = resolveStorages(adapter);
  try {
    session?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
  try {
    if (ownsResumeSession()) local?.removeItem(RESUME_STORAGE_KEY);
    local?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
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
