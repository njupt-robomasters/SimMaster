import { venueForArena, type AssetManifest } from '@/contracts';
import { resolveVenueBundleId } from './runtime/bundleCatalogResolver';
import type {
  BootRestoreDecision,
  EvaluateBootRestoreOptions,
  PersistedSessionState,
} from '@/contracts/SessionPersistenceTypes';

export const DEFAULT_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes tolerance

export function isExpiredSession(savedAtMs: number, nowMs: number, maxAgeMs: number): boolean {
  const ageMs = nowMs - savedAtMs;
  return !Number.isFinite(ageMs) || ageMs > maxAgeMs || ageMs < -MAX_FUTURE_CLOCK_SKEW_MS;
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

  const venueBundle = resolveVenueBundleId(venueForArena(state.arenaId, state.venueId), manifest);
  if (venueBundle) seeds.push(venueBundle);

  if (state.screen === 'arena') {
    const robotBundle = `robot_${state.selectedProfileId}`;
    if (manifest.bundles[robotBundle]?.kind === 'robot') {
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
  if (isExpiredSession(persisted.savedAtMs, nowMs, maxAgeMs)) {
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
