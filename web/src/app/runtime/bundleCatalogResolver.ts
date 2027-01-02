import { venueForArena, type ArenaId, type AssetLoadProgress, type AssetManifest, type VenueId } from '@/contracts';
import { isRobotBodyPath } from '@/contracts/RobotAssetPaths';
import { createLanguageTranslator, type LanguagePreference } from '@/i18n';
import type { AssetManager } from '@/assets';
import { AssetIntegrityError } from '@/assets/assetIntegrity';
import type { LoadedRobotZipPackage } from '@/sim';

const ARENA_DISPLAY_KEYS: Partial<Record<ArenaId, string>> = {
  lab_flat: 'web.arena.labFlat',
};

const ARENA_DISPLAY_FALLBACKS: Record<ArenaId, string> = {
  lab_flat: 'Flat Lab',
  rmul2027_1v1: 'RMUL 2027 1V1',
  rmul2027_3v3: 'RMUL 2027 3V3',
  rmuc2027_7v7: 'RMUC 2027 7V7',
};

export interface RestoreProgressPatch {
  percent?: number;
  phaseLabel?: string;
  currentFile?: string;
  cachedFileCount?: number;
  totalFileCount?: number;
}

export interface RestoreProgressTracker {
  key: string;
  advance: (patch: RestoreProgressPatch) => void;
  stop: () => void;
}

export const COLD_BOOT_DOWNLOAD_END = 70;
export const COLD_BOOT_DECODE_END = 82;
export const BOOT_PREWARM_END = 96;

function makeProgressPayload(
  fields: Partial<AssetLoadProgress> & Pick<AssetLoadProgress, 'phaseLabel' | 'bundleId' | 'percent' | 'isBlocking'>,
): AssetLoadProgress {
  return {
    currentFile: '',
    downloadedBytes: 0,
    totalBytes: 0,
    speedBytesPerSec: 0,
    cachedFileCount: 0,
    totalFileCount: 0,
    updatedFileCount: 0,
    canCancel: false,
    error: null,
    ...fields,
  };
}

export function arenaIdToBundle(arenaId: ArenaId): string {
  return `arena_${arenaId}`;
}

export function venueIdToBundle(venueId: VenueId): string {
  return `venue_${venueId}`;
}

export function getArenaDisplayLabel(arenaId: ArenaId, language?: LanguagePreference): string {
  const key = ARENA_DISPLAY_KEYS[arenaId];
  if (key) return createLanguageTranslator(language)(key);
  return ARENA_DISPLAY_FALLBACKS[arenaId] ?? arenaId;
}

export function resolveArenaBundleId(
  arenaId: ArenaId,
  manifest?: AssetManifest | null,
): string | null {
  const candidate = arenaIdToBundle(arenaId);
  if (!manifest) return candidate;
  if (manifest.bundles[candidate]) return candidate;
  const match = manifest.files.find((f) => f.path.startsWith(`arenas/${arenaId}/`));
  return match && manifest.bundles[match.bundleId] ? match.bundleId : null;
}

export function resolveVenueBundleId(
  venueId: VenueId,
  manifest?: AssetManifest | null,
): string | null {
  const candidate = venueIdToBundle(venueId);
  if (!manifest) return candidate;
  if (manifest.bundles[candidate]) return candidate;
  const venue = manifest.venues?.find(v => v.id === venueId);
  const path = venue?.assetPath ?? venue?.envPath ?? `environments/${venueId}/stadium.glb`;
  const match = manifest.files.find(f => f.path === path);
  return match && manifest.bundles[match.bundleId] ? match.bundleId : null;
}

/**
 * Resolves a robot profile ID to its remote asset manifest bundle ID without hardcoding
 * vehicle IDs. Custom user-imported ZIP packages return `null` (served from Blob URLs).
 */
export function resolveRobotBundleId(
  profileId: string,
  manifest?: AssetManifest | null,
  customProfileIds?: ReadonlySet<string>,
): string | null {
  const normalized = profileId.trim();
  if (!normalized || customProfileIds?.has(normalized)) return null;
  const candidate = `robot_${normalized}`;
  if (!manifest) return candidate;
  if (manifest.bundles[candidate]?.kind === 'robot') return candidate;
  const match = manifest.files.find((f) =>
    f.path === `robots/${normalized}/robot.json` && manifest.bundles[f.bundleId]?.kind === 'robot');
  return match && manifest.bundles[match.bundleId] ? match.bundleId : null;
}

export function resolveStartupBundleRoots(
  manifest: AssetManifest | null,
  arenaId: ArenaId,
  venueId: VenueId,
): string[] {
  if (!manifest) return [];
  const roots: string[] = [];
  for (const bundle of Object.values(manifest.bundles)) {
    if (bundle.stage === 0) roots.push(bundle.id);
  }
  if (roots.length === 0 && manifest.bundles.core) roots.push('core');
  const arenaBundle = resolveArenaBundleId(arenaId, manifest);
  if (arenaBundle && !roots.includes(arenaBundle)) roots.push(arenaBundle);
  const venueBundle = resolveVenueBundleId(venueForArena(arenaId, venueId), manifest);
  if (venueBundle && !roots.includes(venueBundle)) roots.push(venueBundle);
  return roots;
}

export function resolveTransitiveStartupBundleIds(
  manifest: AssetManifest | null,
  arenaId: ArenaId,
  venueId: VenueId,
): string[] {
  if (!manifest) return [];
  const roots = resolveStartupBundleRoots(manifest, arenaId, venueId);
  const resolved: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    const bundle = manifest.bundles[id];
    if (!bundle) return;
    visited.add(id);
    for (const dep of bundle.dependencies) {
      visit(dep);
    }
    resolved.push(id);
  };
  for (const root of roots) {
    visit(root);
  }
  return resolved;
}

export function resolveArenaSwitchBundleRoots(
  manifest: AssetManifest | null,
  arenaId: ArenaId,
  venueId: VenueId,
): { roots: string[]; arenaBundle: string } {
  const arenaBundle = resolveArenaBundleId(arenaId, manifest);
  const venueBundle = resolveVenueBundleId(venueForArena(arenaId, venueId), manifest);
  const roots: string[] = [];
  if (arenaBundle) roots.push(arenaBundle);
  if (venueBundle && !roots.includes(venueBundle)) roots.push(venueBundle);
  return { roots, arenaBundle: arenaBundle ?? arenaIdToBundle(arenaId) };
}

export function resolveArenaEntryBundleRoots(
  manifest: AssetManifest | null,
  arenaId: ArenaId,
  venueId: VenueId,
  profileId: string,
  customProfileIds?: ReadonlySet<string>,
): { roots: string[]; arenaBundle: string; primaryBundleId: string } {
  const arenaBundle = resolveArenaBundleId(arenaId, manifest);
  const venueBundle = resolveVenueBundleId(venueForArena(arenaId, venueId), manifest);
  const robotBundle = resolveRobotBundleId(profileId, manifest, customProfileIds);
  const roots: string[] = [];
  if (arenaBundle) roots.push(arenaBundle);
  if (venueBundle && !roots.includes(venueBundle)) roots.push(venueBundle);
  if (robotBundle && !roots.includes(robotBundle)) roots.push(robotBundle);
  for (const bundle of Object.values(manifest?.bundles ?? {})) {
    if (bundle.kind === 'audio' && bundle.stage === 2) roots.push(bundle.id);
  }
  const resolvedArena = arenaBundle ?? arenaIdToBundle(arenaId);
  return { roots, arenaBundle: resolvedArena, primaryBundleId: robotBundle ?? resolvedArena };
}

export function makeVisualKey(arenaId: ArenaId, venueId: VenueId): string {
  return `${arenaId}|${venueId}`;
}

export function parseVisualKey(
  key: string | null,
): { arenaId: ArenaId; venueId: VenueId } | null {
  if (!key) return null;
  const idx = key.indexOf('|');
  return idx > 0
    ? { arenaId: key.slice(0, idx) as ArenaId, venueId: key.slice(idx + 1) as VenueId }
    : null;
}

let activeManifestBlob: { manifest: AssetManifest; url: string } | null = null;

export function revokeCachedManifestBlobUrl(manifest?: AssetManifest | null): void {
  if (!activeManifestBlob) return;
  if (manifest && activeManifestBlob.manifest !== manifest) return;
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(activeManifestBlob.url);
  }
  activeManifestBlob = null;
}

export function waitMs(durationMs: number): Promise<void> {
  if (durationMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, durationMs);
  });
}

export function waitOneAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function getCachedManifestBlobUrl(manifest: AssetManifest): string | null {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }
  if (activeManifestBlob?.manifest === manifest) return activeManifestBlob.url;
  try {
    revokeCachedManifestBlobUrl();
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(manifest)], { type: 'application/json' }),
    );
    activeManifestBlob = { manifest, url };
    return url;
  } catch {
    return null;
  }
}

export type ImportedRobotBody = Pick<LoadedRobotZipPackage, 'profileId' | 'manifest' | 'visualBytes' |
  'manifestBlobUrl' | 'visualBlobUrl' | 'materialsBlobUrl' | 'physicsBlobUrl'>;

/** The GLB fast path runs before URL resolution and must prefer an imported package over a built-in profile. */
export async function resolveImportedModelBuffer(
  relPath: string,
  customPackages: ReadonlyMap<string, ImportedRobotBody>,
): Promise<ArrayBuffer | null> {
  if (!customPackages.size || !relPath.startsWith('robots/')) return null;
  const pkg = customPackages.get(relPath.split('/', 3)[1]);
  if (!pkg || relPath !== `robots/${pkg.profileId}/${pkg.manifest.visualPath}`) return null;
  return pkg.visualBytes.slice().buffer;
}

export async function resolveAssetObjectUrl(
  relPath: string,
  customPackages: ReadonlyMap<string, ImportedRobotBody>,
  assets: AssetManager,
): Promise<string> {
  const clean = relPath.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');
  const robotFile = clean.match(/^robots\/[^/]+\/(.+)$/)?.[1];
  if (robotFile && !isRobotBodyPath(robotFile)) throw new AssetIntegrityError('Invalid robot body asset: ' + clean);
  if (clean === 'manifest.json') {
    const loadedManifest = assets.getManifest();
    if (loadedManifest) {
      const cachedUrl = getCachedManifestBlobUrl(loadedManifest);
      if (cachedUrl) return cachedUrl;
    }
  }
  for (const [profileId, pkg] of customPackages.entries()) {
    const prefix = `robots/${profileId}/`;
    if (clean.startsWith(prefix)) {
      const sub = clean.slice(prefix.length);
      if (sub === 'robot.json' && pkg.manifestBlobUrl) return pkg.manifestBlobUrl;
      if (sub === pkg.manifest.visualPath && pkg.visualBlobUrl) return pkg.visualBlobUrl;
      if (sub === pkg.manifest.materialsPath && pkg.materialsBlobUrl) return pkg.materialsBlobUrl;
      if (sub === pkg.manifest.physicsPath && pkg.physicsBlobUrl) return pkg.physicsBlobUrl;
    }
  }
  try {
    const url = await assets.getObjectUrl(clean);
    if (url) return url;
  } catch (error) {
    if (error instanceof AssetIntegrityError) throw error;
    // Fall back to direct URL if manifest hasn't cached this path yet
  }
  return `./assets/${clean}`;
}

/**
 * Smooth non-blocking progress driver (`isBlocking: false`) for zero-splash cache-hit refreshes.
 */
export function createRestoreProgressTracker(params: {
  arenaId: ArenaId;
  venueId: VenueId;
  visualReadyTimeoutMs: number;
  initialCounts?: { cachedFileCount?: number; totalFileCount?: number };
  /**
   * When `true`, real GPU backend / asset decode / yielded shader prewarm milestones drive
   * monotonic progress (10% -> 15% -> 30% -> 45%..70% -> 70%..96% -> 100%) with zero synthetic
   * timers or premature jumps to 85%.
   */
  realPipelineDriven?: boolean;
  /** Duration in ms to hold at 100% so CSS progress fill finishes cleanly before fade-out. */
  completeHoldMs?: number;
  waitForVisualReady: (arenaId: ArenaId, venueId: VenueId, timeoutMs: number) => Promise<boolean>;
  emitProgress: (progress: AssetLoadProgress | null) => void;
  onFinished: (tracker: RestoreProgressTracker) => void;
  onTimeoutWarn: (message: string) => void;
}): RestoreProgressTracker {
  const { arenaId, venueId, visualReadyTimeoutMs, initialCounts } = params;
  const realPipelineDriven = Boolean(params.realPipelineDriven);
  const completeHoldMs = Math.max(0, params.completeHoldMs ?? 0);
  const arenaBundle = arenaIdToBundle(arenaId);
  const t = createLanguageTranslator();
  const arenaLabel = getArenaDisplayLabel(arenaId);
  let disposed = false;
  let currentPercent = 0;
  let currentLabel = realPipelineDriven ? t('web.loading.verifyCacheManifest') : t('web.loading.init3dEngine');
  let currentFile = realPipelineDriven ? 'manifest.json' : t('web.loading.renderPipeline');
  let cachedFiles = Math.max(1, initialCounts?.cachedFileCount ?? 1);
  let totalFiles = Math.max(cachedFiles, initialCounts?.totalFileCount ?? cachedFiles);

  const advance = (patch: RestoreProgressPatch) => {
    if (disposed) return;
    if (typeof patch.cachedFileCount === 'number' && patch.cachedFileCount > 0) cachedFiles = patch.cachedFileCount;
    if (typeof patch.totalFileCount === 'number' && patch.totalFileCount > 0) {
      totalFiles = Math.max(cachedFiles, patch.totalFileCount);
    }
    if (typeof patch.percent === 'number') {
      const clamped = Math.max(0, Math.min(100, patch.percent));
      if (clamped > currentPercent) currentPercent = clamped;
    }
    if (patch.phaseLabel) currentLabel = patch.phaseLabel;
    if (patch.currentFile !== undefined) currentFile = patch.currentFile;
    params.emitProgress(
      makeProgressPayload({
        phaseLabel: currentLabel,
        bundleId: arenaBundle,
        currentFile,
        percent: currentPercent,
        cachedFileCount: cachedFiles,
        totalFileCount: totalFiles,
        isBlocking: false,
      }),
    );
  };

  let stage2Timer: ReturnType<typeof setTimeout> | null = null;
  let stage3Timer: ReturnType<typeof setTimeout> | null = null;
  let creepInterval: ReturnType<typeof setInterval> | null = null;

  if (realPipelineDriven) {
    advance({
      percent: 10,
      phaseLabel: t('web.loading.verifyLocalCacheArena', arenaLabel),
      currentFile: 'manifest.json',
    });
  } else {
    advance({ percent: 20, phaseLabel: t('web.loading.init3dEngine'), currentFile: t('web.loading.renderPipeline') });
    stage2Timer = setTimeout(() => {
      if (!disposed && currentPercent < 55) {
        advance({
          percent: 55,
          phaseLabel: t('web.loading.readCachedArena', arenaLabel),
          currentFile: `arenas/${arenaId}/field.glb`,
        });
      }
    }, 220);

    stage3Timer = setTimeout(() => {
      if (disposed) return;
      if (currentPercent < 85) {
        advance({
          percent: 85,
          phaseLabel: t('web.loading.assemblePropsVenue', arenaLabel),
          currentFile: `arenas/${arenaId}/field.glb`,
        });
      }
      creepInterval = setInterval(() => {
        if (!disposed && currentPercent < 98) {
          advance({
            percent: Math.min(98, currentPercent + 3),
            phaseLabel: t('web.loading.assemblingArena', arenaLabel),
            currentFile: `arenas/${arenaId}/field.glb`,
          });
        }
      }, 280);
    }, 550);
  }

  const stopTimers = () => {
    if (stage2Timer) {
      clearTimeout(stage2Timer);
      stage2Timer = null;
    }
    if (stage3Timer) {
      clearTimeout(stage3Timer);
      stage3Timer = null;
    }
    if (creepInterval) {
      clearInterval(creepInterval);
      creepInterval = null;
    }
  };

  const tracker: RestoreProgressTracker = {
    key: makeVisualKey(arenaId, venueId),
    advance,
    stop: () => {
      disposed = true;
      stopTimers();
    },
  };

  void params.waitForVisualReady(arenaId, venueId, visualReadyTimeoutMs).then(async (ready) => {
    if (disposed) return;
    stopTimers();
    if (ready) {
      advance({
        percent: 100,
        phaseLabel: t('web.loading.firstFrameReadyArena', arenaLabel),
        currentFile: '',
      });
      if (completeHoldMs > 0) {
        await waitMs(completeHoldMs);
      }
      await waitOneAnimationFrame();
    } else {
      params.onTimeoutWarn(`Instant-restore visual-ready wait timed out (${visualReadyTimeoutMs}ms) for ${arenaId}`);
    }
    if (disposed) return;
    disposed = true;
    params.onFinished(tracker);
    params.emitProgress(null);
  });

  return tracker;
}

export async function presentReadySplash(
  progress: AssetLoadProgress,
  emitProgress: (progress: AssetLoadProgress) => void,
): Promise<void> {
  const t = createLanguageTranslator();
  emitProgress({ ...progress, percent: 100, phaseLabel: t('web.loading.firstFrameReady'), currentFile: '', error: null });
  // Paint the opaque canvas and 100% before releasing the blocking layer.
  await waitOneAnimationFrame();
  await waitOneAnimationFrame();
}

export async function runBlockingColdBootPreload(params: {
  assets: AssetManager;
  manifest: AssetManifest | null;
  arenaId: ArenaId;
  venueId: VenueId;
  visualReadyTimeoutMs: number;
  emitProgress: (progress: AssetLoadProgress | null) => void;
  onBootAssetsReadyForViewport: () => void;
  waitForVisualReady: (arenaId: ArenaId, venueId: VenueId, timeoutMs: number) => Promise<boolean>;
  onVisualUnavailable: () => void;
}): Promise<void> {
  const { assets, manifest, arenaId, venueId, visualReadyTimeoutMs } = params;
  const arenaBundle = arenaIdToBundle(arenaId);
  const startupRoots = resolveStartupBundleRoots(manifest, arenaId, venueId);
  const t = createLanguageTranslator();
  const label = t('web.loading.preloadCoreArena', getArenaDisplayLabel(arenaId));

  params.emitProgress(makeProgressPayload({ phaseLabel: label, bundleId: arenaBundle, percent: 0, isBlocking: true }));

  const loadResult =
    startupRoots.length > 0
      ? await assets.loadBundlesWithDeps(startupRoots, {
          blocking: true,
          forceManifestRefresh: false,
          primaryBundleId: arenaBundle,
          phaseLabel: label,
          maxPercent: COLD_BOOT_DOWNLOAD_END,
          clearOnComplete: false,
        })
      : await assets.loadStage0Core({
          blocking: true,
          forceManifestRefresh: false,
          maxPercent: COLD_BOOT_DOWNLOAD_END,
          clearOnComplete: false,
        });

  const displayBytes = loadResult.downloadedBytes || loadResult.cachedBytes;
  const readyFiles = loadResult.cachedFileCount + loadResult.downloadedFileCount;

  const assembly = makeProgressPayload({
    phaseLabel: t('web.loading.assembling3dArena'),
    bundleId: arenaBundle,
    currentFile: `arenas/${arenaId}/field.glb`,
    downloadedBytes: displayBytes,
    totalBytes: displayBytes,
    percent: COLD_BOOT_DOWNLOAD_END,
    cachedFileCount: readyFiles,
    totalFileCount: loadResult.totalFileCount,
    updatedFileCount: loadResult.updatedFileCount,
    isBlocking: true,
  });
  params.emitProgress(assembly);
  params.onBootAssetsReadyForViewport();
  const ready = await params.waitForVisualReady(arenaId, venueId, visualReadyTimeoutMs);
  if (!ready) {
    params.onVisualUnavailable();
    return;
  }
  await presentReadySplash(assembly, params.emitProgress);
}
