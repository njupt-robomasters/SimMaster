import type { ArenaId, AssetLoadProgress, AssetManifest, VenueId } from '@/contracts';
import type { AssetManager, BundleLoadResult } from '@/assets';
import type { LoadedRobotZipPackage } from '@/sim';
import { DEFAULT_ARENAS } from '@/store/catalog';
import type { ArenaCatalogEntry } from '@/store/types';

const ARENA_DISPLAY_LABELS: Record<ArenaId, string> = {
  lab_flat: '平地实验室',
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

export function venueIdToBundle(venueId: VenueId): string | null {
  return venueId === 'none' ? null : `venue_${venueId}`;
}

export function getArenaDisplayLabel(arenaId: ArenaId): string {
  return ARENA_DISPLAY_LABELS[arenaId] ?? arenaId;
}

export function getFormatForArena(
  arenaId: ArenaId,
  arenas: readonly ArenaCatalogEntry[] = DEFAULT_ARENAS,
): 'LAB' | '1V1' | '3V3' | '7V7' {
  return arenas.find((item) => item.id === arenaId)?.format ?? '7V7';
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
  if (!candidate) return null;
  if (!manifest) return candidate;
  if (manifest.bundles[candidate]) return candidate;
  const match = manifest.files.find((f) => f.path.startsWith(`venues/${venueId}/`));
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
  if (manifest.bundles[candidate]) return candidate;
  const match = manifest.files.find((f) => f.path.startsWith(`robots/${normalized}/`));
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
  const venueBundle = resolveVenueBundleId(venueId, manifest);
  if (venueBundle && !roots.includes(venueBundle)) roots.push(venueBundle);
  return roots;
}

export function resolveArenaSwitchBundleRoots(
  manifest: AssetManifest | null,
  arenaId: ArenaId,
  venueId: VenueId,
): { roots: string[]; arenaBundle: string } {
  const arenaBundle = resolveArenaBundleId(arenaId, manifest);
  const venueBundle = resolveVenueBundleId(venueId, manifest);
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
  const venueBundle = resolveVenueBundleId(venueId, manifest);
  const robotBundle = resolveRobotBundleId(profileId, manifest, customProfileIds);
  const roots: string[] = [];
  if (arenaBundle) roots.push(arenaBundle);
  if (venueBundle && !roots.includes(venueBundle)) roots.push(venueBundle);
  if (robotBundle && !roots.includes(robotBundle)) roots.push(robotBundle);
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

const manifestBlobUrlCache = new WeakMap<AssetManifest, string>();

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
  const existing = manifestBlobUrlCache.get(manifest);
  if (existing) return existing;
  try {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(manifest)], { type: 'application/json' }),
    );
    manifestBlobUrlCache.set(manifest, url);
    return url;
  } catch {
    return null;
  }
}

export async function resolveAssetObjectUrl(
  relPath: string,
  customPackages: ReadonlyMap<string, LoadedRobotZipPackage>,
  assets: AssetManager,
): Promise<string> {
  const clean = relPath.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');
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
      if (sub === 'model/robot.glb' && pkg.visualBlobUrl) return pkg.visualBlobUrl;
      if (sub === 'model/materials.json' && pkg.materialsBlobUrl) return pkg.materialsBlobUrl;
      if (sub === 'physics/robot.xml' && pkg.physicsBlobUrl) return pkg.physicsBlobUrl;
    }
  }
  try {
    const url = await assets.getObjectUrl(clean);
    if (url) return url;
  } catch {
    // Fall back to direct URL if manifest hasn't cached this path yet
  }
  return `./assets/${clean}`;
}

export function startDelayedAssemblyTicker(params: {
  arenaId: ArenaId;
  arenaBundle: string;
  loadResult: BundleLoadResult | null;
  delayMs: number;
  isCurrent: () => boolean;
  emitProgress: (progress: AssetLoadProgress | null) => void;
}): () => void {
  const { arenaId, arenaBundle, loadResult, delayMs, isCurrent, emitProgress } = params;
  const readyFiles = (loadResult?.cachedFileCount ?? 0) + (loadResult?.downloadedFileCount ?? 0);
  const totalFiles = loadResult?.totalFileCount ?? readyFiles;
  const displayBytes =
    loadResult && loadResult.downloadedFileCount > 0 ? loadResult.downloadedBytes : 0;

  let pct = 96;
  let ticker: ReturnType<typeof setInterval> | null = null;
  const emit = (value: number) => {
    if (!isCurrent()) return;
    emitProgress(
      makeProgressPayload({
        phaseLabel: '正在装配 3D 赛场...',
        bundleId: arenaBundle,
        currentFile: `arenas/${arenaId}/field.glb`,
        downloadedBytes: displayBytes,
        totalBytes: displayBytes,
        percent: value,
        cachedFileCount: readyFiles,
        totalFileCount: totalFiles,
        updatedFileCount: loadResult?.updatedFileCount ?? 0,
        isBlocking: false,
      }),
    );
  };

  const delayTimer = setTimeout(() => {
    if (!isCurrent()) return;
    emit(pct);
    ticker = setInterval(() => {
      if (isCurrent() && pct < 99) {
        pct += 1;
        emit(pct);
      }
    }, 300);
  }, delayMs);

  return () => {
    clearTimeout(delayTimer);
    if (ticker) clearInterval(ticker);
  };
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
   * monotonic progress (10% -> 15% -> 30% -> 45%..70% -> 75%..95% -> 100%) with zero synthetic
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
  const completeHoldMs = Math.max(0, params.completeHoldMs ?? (realPipelineDriven ? 180 : 0));
  const arenaBundle = arenaIdToBundle(arenaId);
  const arenaLabel = getArenaDisplayLabel(arenaId);
  let disposed = false;
  let currentPercent = 0;
  let currentLabel = realPipelineDriven ? '校验本地缓存与清单...' : '初始化 3D 渲染引擎...';
  let currentFile = realPipelineDriven ? 'manifest.json' : 'WebGPU / WebGL2 渲染管线';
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
      phaseLabel: `校验本地缓存 · ${arenaLabel}`,
      currentFile: 'manifest.json',
    });
  } else {
    advance({ percent: 20, phaseLabel: '初始化 3D 渲染引擎...', currentFile: 'WebGPU / WebGL2 渲染管线' });
    stage2Timer = setTimeout(() => {
      if (!disposed && currentPercent < 55) {
        advance({
          percent: 55,
          phaseLabel: `读取本地缓存赛场 · ${arenaLabel}`,
          currentFile: `arenas/${arenaId}/field.glb`,
        });
      }
    }, 220);

    stage3Timer = setTimeout(() => {
      if (disposed) return;
      if (currentPercent < 85) {
        advance({
          percent: 85,
          phaseLabel: `装配道具与 3D 场馆 · ${arenaLabel}`,
          currentFile: `arenas/${arenaId}/field.glb`,
        });
      }
      creepInterval = setInterval(() => {
        if (!disposed && currentPercent < 98) {
          advance({
            percent: Math.min(98, currentPercent + 3),
            phaseLabel: `正在装配 3D 赛场 · ${arenaLabel}`,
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
        phaseLabel: `3D 赛场首帧就绪 · ${arenaLabel}`,
        currentFile: `arenas/${arenaId}/field.glb`,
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

export async function runBlockingColdBootPreload(params: {
  assets: AssetManager;
  manifest: AssetManifest | null;
  arenaId: ArenaId;
  venueId: VenueId;
  visualReadyTimeoutMs: number;
  emitProgress: (progress: AssetLoadProgress | null) => void;
  onBootAssetsReadyForViewport: () => void;
  waitForVisualReady: (arenaId: ArenaId, venueId: VenueId, timeoutMs: number) => Promise<boolean>;
  onTimeoutWarn: (message: string) => void;
}): Promise<void> {
  const { assets, manifest, arenaId, venueId, visualReadyTimeoutMs } = params;
  const arenaBundle = arenaIdToBundle(arenaId);
  const startupRoots = resolveStartupBundleRoots(manifest, arenaId, venueId);
  const label = `预加载核心与 ${getArenaDisplayLabel(arenaId)} 赛场`;

  params.emitProgress(makeProgressPayload({ phaseLabel: label, bundleId: arenaBundle, percent: 0, isBlocking: true }));

  const loadResult: BundleLoadResult | null =
    startupRoots.length > 0
      ? await assets.loadBundlesWithDeps(startupRoots, {
          blocking: true,
          forceManifestRefresh: false,
          primaryBundleId: arenaBundle,
          phaseLabel: label,
          maxPercent: 95,
          clearOnComplete: false,
        })
      : await assets
          .loadStage0Core({
            blocking: true,
            forceManifestRefresh: false,
            maxPercent: 95,
            clearOnComplete: false,
          })
          .catch(() => null);

  const displayBytes =
    loadResult && loadResult.downloadedBytes > 0 ? loadResult.downloadedBytes : loadResult?.cachedBytes ?? 0;
  const readyFiles = (loadResult?.cachedFileCount ?? 0) + (loadResult?.downloadedFileCount ?? 0);
  const totalFiles = loadResult?.totalFileCount ?? readyFiles;

  let assemblyPct = 96;
  const emitAssembly = (pct: number) => {
    params.emitProgress(
      makeProgressPayload({
        phaseLabel: '正在装配 3D 赛场...',
        bundleId: arenaBundle,
        currentFile: `arenas/${arenaId}/field.glb`,
        downloadedBytes: displayBytes,
        totalBytes: displayBytes,
        percent: pct,
        cachedFileCount: readyFiles,
        totalFileCount: totalFiles,
        updatedFileCount: loadResult?.updatedFileCount ?? 0,
        isBlocking: true,
      }),
    );
  };

  emitAssembly(assemblyPct);
  params.onBootAssetsReadyForViewport();
  const ticker = setInterval(() => {
    if (assemblyPct < 99) {
      assemblyPct += 1;
      emitAssembly(assemblyPct);
    }
  }, 350);
  try {
    const ready = await params.waitForVisualReady(arenaId, venueId, visualReadyTimeoutMs);
    if (!ready) {
      params.onTimeoutWarn(`Splash visual-ready wait timed out (${visualReadyTimeoutMs}ms) for ${arenaId}, proceeding to menu`);
    }
  } finally {
    clearInterval(ticker);
  }
  emitAssembly(100);
  await waitOneAnimationFrame();
}
