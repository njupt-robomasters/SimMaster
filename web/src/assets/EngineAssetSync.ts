import type {
  AssetFileEntry, AssetManifest, EngineAssetPlan, EngineAssetTransport,
} from '@/contracts';
import { bytesToHex, sha256 } from '@/identity/cryptoPrimitives';
import type { AssetManager } from './AssetManager';
import { resolveDependencies } from './manifestIndex';

export interface EngineAssetSelection {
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
  const { official, archives } = selection;
  const plan: EngineAssetPlan = { files: [] };
  const sources = new Map<string, AssetFileEntry[] | Blob>();
  const addBlob = async (path: string, blob: Blob) => {
    signal.throwIfAborted();
    const sha256 = await digest(blob);
    plan.files.push({ path, sha256, size: blob.size });
    sources.set(sha256, blob);
  };

  if (official) {
    const { manifest, bundles, profiles } = official;
    const included = new Set(resolveDependencies(manifest, bundles));
    // Native rendering needs an HDR even with venue geometry turned off.
    const fallbackEnv = manifest.files.some(f => included.has(f.bundleId) && f.path.endsWith('.hdr'))
      ? undefined : manifest.venues?.find(venue => venue.envPath)?.envPath;
    for (const file of manifest.files) {
      const { path, sha256, sizeBytes } = file;
      if (path.startsWith('robots/')) {
        // The firmware bundle can contain ELF files for several profiles.
        const profile = path.split('/')[1];
        if (!profiles.has(profile) || archives.has(profile)) continue;
      } else if ((!included.has(file.bundleId) && path !== fallbackEnv) ||
          !/^(arenas|environments|textures|images\/stickers)\//.test(path)) continue;
      plan.files.push({ path, sha256, size: sizeBytes });
      const aliases = sources.get(sha256);
      if (Array.isArray(aliases)) aliases.push(file);
      else sources.set(sha256, [file]);
    }
    await addBlob('manifest.json', new Blob([JSON.stringify(manifest)], { type: 'application/json' }));
  }
  for (const [profile, archive] of archives) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile) || !archive.size || archive.size > 128 * 1024 * 1024) {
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
