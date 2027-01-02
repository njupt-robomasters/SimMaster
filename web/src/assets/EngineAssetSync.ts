import { DEFAULT_VENUE_ID } from '@/contracts/ISimulationSession';
import type {
  AssetFileEntry, AssetManifest, EngineAssetPlan, EngineAssetTransport,
} from '@/contracts';
import { isRobotProfileId } from '@/contracts/RobotAssetPaths';
import { bytesToHex, sha256 } from '@/contracts/cryptoPrimitives';
import type { AssetManager } from './AssetManager';
import { resolveDependencies, robotLocalAssets } from './manifestIndex';

export interface EngineAssetSelection {
  /** The local MCU driver, independent of which other robots occupy the field. */
  localProfileId?: string;
  /** Null when Engine already has a local asset tree. */
  official: {
    manifest: AssetManifest;
    bundles: readonly string[];
    profiles: ReadonlySet<string>;
  } | null;
  archives: ReadonlyMap<string, Blob>;
}

const digests = new WeakMap<Blob, string>();

async function digest(blob: Blob): Promise<string> {
  const existing = digests.get(blob);
  if (existing) return existing;
  const hash = bytesToHex(await sha256(new Uint8Array(await blob.arrayBuffer())));
  digests.set(blob, hash);
  return hash;
}

/** Keep the original manifest intact. Only project the selected scene and robot files. */
async function buildPlan(selection: EngineAssetSelection, signal: AbortSignal) {
  const { official, archives, localProfileId } = selection;
  const plan: EngineAssetPlan = { files: [] };
  if (localProfileId !== undefined) {
    if (!isRobotProfileId(localProfileId)) throw new Error('Invalid local robot ID');
    plan.localRobotIds = [localProfileId];
  }
  const sources = new Map<string, AssetFileEntry[] | Blob>();
  const addBlob = async (path: string, blob: Blob) => {
    signal.throwIfAborted();
    const sha256 = await digest(blob);
    plan.files.push({ path, sha256, size: blob.size });
    sources.set(sha256, blob);
  };

  if (official) {
    const { manifest, bundles, profiles } = official;
    const roots = [...bundles];
    if (localProfileId && !archives.has(localProfileId)) {
      const local = robotLocalAssets(manifest, localProfileId);
      if (!local || !profiles.has(localProfileId)) throw new Error('Missing local robot bundle: ' + localProfileId);
      roots.push(local.ecu.bundleId);
    }
    const included = new Set(resolveDependencies(manifest, roots));
    // A geometry-free plan needs the default probe, independent of catalog order.
    const fallbackEnv = manifest.files.some(f => included.has(f.bundleId) && f.path.endsWith('.hdr'))
      ? undefined : manifest.venues?.find(venue => venue.id === 'none')?.envPath
        ?? manifest.venues?.find(venue => venue.id === DEFAULT_VENUE_ID)?.envPath;
    for (const file of manifest.files) {
      const { path, sha256, sizeBytes } = file;
      if (path.startsWith('robots/shared/')) {
        if (path.startsWith('robots/shared/controllers/')) continue;
        if (path.startsWith('robots/shared/drivers/') && !localProfileId) continue;
      } else if (path.startsWith('robots/')) {
        const [, profile, layer] = path.split('/', 3);
        if (!profiles.has(profile) || archives.has(profile) || !included.has(file.bundleId)) continue;
        if (layer === 'local' && (profile !== localProfileId || path.endsWith('/local/controller.js'))) continue;
      } else if ((!included.has(file.bundleId) && path !== fallbackEnv) ||
          !/^(arenas|environments)\//.test(path)) continue;
      plan.files.push({ path, sha256, size: sizeBytes });
      const aliases = sources.get(sha256);
      if (Array.isArray(aliases)) aliases.push(file);
      else sources.set(sha256, [file]);
    }
    await addBlob('manifest.json', new Blob([JSON.stringify(manifest)], { type: 'application/json' }));
  }
  for (const [profile, archive] of archives) {
    if (!isRobotProfileId(profile) || !archive.size || archive.size > 128 * 1024 * 1024) {
      throw new Error('Invalid robot ZIP');
    }
    await addBlob('imports/' + profile + '.zip', archive);
  }
  return { plan, sources };
}

/** Return true only when the active Engine asset root has actually changed. */
export async function syncEngineAssets(
  assets: AssetManager,
  transport: EngineAssetTransport,
  selection: EngineAssetSelection,
  signal: AbortSignal,
): Promise<boolean> {
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (selection.official && assets.getManifest() !== selection.official.manifest) {
      throw new Error('Asset manifest changed');
    }
  };
  const { plan, sources } = await buildPlan(selection, signal);
  assertCurrent();
  const delta = await transport.planAssets(plan, signal);
  assertCurrent();
  if (delta?.local !== (selection.official === null) || typeof delta.ready !== 'boolean' ||
      !Array.isArray(delta.missing) || (delta.ready && delta.missing.length > 0) ||
      delta.missing.some(hash => !sources.has(hash))) {
    throw new Error('Invalid engine asset plan');
  }
  if (delta.ready) return false;

  const pending = [...new Set(delta.missing)];
  const failed = new AbortController();
  const uploadSignal = AbortSignal.any([signal, failed.signal]);
  const upload = async () => {
    while (pending.length) {
      uploadSignal.throwIfAborted();
      const hash = pending.pop()!;
      const source = sources.get(hash)!;
      const blob = Array.isArray(source) ? await assets.getEngineBlob(source, uploadSignal) : source;
      uploadSignal.throwIfAborted();
      await transport.putAsset(hash, blob, uploadSignal);
    }
  };
  const workers = Array.from({ length: Math.min(3, pending.length) }, upload);
  try {
    await Promise.all(workers);
  } catch (error) {
    failed.abort();
    await Promise.allSettled(workers);
    throw error;
  }
  assertCurrent();
  await transport.commitAssets(plan, signal);
  assertCurrent();
  return true;
}
