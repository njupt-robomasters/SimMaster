import type {
  ArenaId,
  AssetManifest,
  CameraMode,
  ControlSource,
  TeamSide,
  VenueId,
} from '@/contracts';
import type { AppScreen } from '@/store/types';

export const SESSION_STORAGE_KEY = 'SIMMASTER_SESSION_V2';
export const DEFAULT_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes tolerance

export type PersistedScreen = 'menu' | 'solo' | 'lobby' | 'room' | 'arena';

export interface PersistedSessionState {
  schemaVersion: 2;
  appVersion: string;
  manifestHash: string;
  savedAtMs: number;
  screen: PersistedScreen;
  arenaId: ArenaId;
  venueId: VenueId;
  selectedProfileId: string;
  selectedTeam: TeamSide;
  selectedRobotId: number;
  controlSource: ControlSource;
  cameraMode: CameraMode;
  roomCode?: string;
  roomName?: string;
  wasRoomOwner?: boolean;
  hadCompletedInitialLoad: boolean;
}

export type BootRestoreDecision =
  | {
      mode: 'instant-restore';
      skipSplash: true;
      targetState: PersistedSessionState;
      manifestHash: string;
    }
  | {
      mode: 'full-reload-updated';
      skipSplash: false;
      reason: 'app-or-assets-updated';
      fallbackScreen: 'menu';
      previousVersion: string;
      nextVersion: string;
      manifestHash: string;
    }
  | {
      mode: 'cold-boot';
      skipSplash: false;
      reason: 'no-prior-state' | 'initial-load-incomplete' | 'expired' | 'cache-missing';
      fallbackScreen: 'menu';
      manifestHash: string;
    };

export interface EvaluateBootRestoreOptions {
  nowMs?: number;
  /** Maximum age before persisted state expires back to cold boot (default 24h; pass Infinity to disable) */
  maxAgeMs?: number;
  /** Optional explicit flag from cache check; `false` forces cold boot + splash */
  cachedBundlesReady?: boolean;
  /** Optional cached `path -> sha256` lookup to verify required bundles against `remoteManifest` */
  cachedFileHashes?: Record<string, string> | ReadonlyMap<string, string>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SessionStorageAdapter {
  local?: StorageLike | null;
  session?: StorageLike | null;
}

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
  options: EvaluateBootRestoreOptions = {},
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

  // Case 2: App version or cloud manifest fingerprint changed -> MUST reload from scratch with Splash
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

  if (typeof r.roomCode === 'string' && r.roomCode.length > 0) {
    state.roomCode = r.roomCode;
  }
  if (typeof r.roomName === 'string' && r.roomName.length > 0) {
    state.roomName = r.roomName;
  }
  if (typeof r.wasRoomOwner === 'boolean') {
    state.wasRoomOwner = r.wasRoomOwner;
  }

  return state;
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
 * Persists the current session state into both `localStorage` and the tab-scoped `sessionStorage` mirror.
 */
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
  if (local) {
    try {
      local.setItem(SESSION_STORAGE_KEY, serialized);
      wrote = true;
    } catch {
      // Ignore quota / privacy mode errors
    }
  }
  return wrote;
}

/**
 * Loads the persisted session state, preferring the current tab's `sessionStorage` mirror
 * and falling back to `localStorage`. Resilient to corrupted or legacy payloads.
 */
export function loadPersistedSession(
  adapter?: SessionStorageAdapter,
): PersistedSessionState | null {
  const { local, session } = resolveStorages(adapter);

  if (session) {
    try {
      const parsed = parsePersistedSession(session.getItem(SESSION_STORAGE_KEY));
      if (parsed) return parsed;
    } catch {
      // Ignore storage access errors
    }
  }

  if (local) {
    try {
      const parsed = parsePersistedSession(local.getItem(SESSION_STORAGE_KEY));
      if (parsed) return parsed;
    } catch {
      // Ignore storage access errors
    }
  }

  return null;
}

/**
 * Clears persisted session state from both `sessionStorage` and `localStorage`.
 */
export function clearPersistedSession(adapter?: SessionStorageAdapter): void {
  const { local, session } = resolveStorages(adapter);
  try {
    session?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
  try {
    local?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
}
