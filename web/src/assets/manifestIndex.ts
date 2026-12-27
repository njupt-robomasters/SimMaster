import type { AssetFileEntry, AssetManifest } from '@/contracts';
import { AssetIntegrityError, validateEntry } from './assetIntegrity';
import { normalizeAssetPath } from './format';

export function resolveDependencies(manifest: AssetManifest, bundleIds: readonly string[]): string[] {
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new AssetIntegrityError('Circular bundle dependency: ' + id);
    const bundle = manifest.bundles[id];
    if (!bundle || bundle.id !== id) throw new AssetIntegrityError('Unknown asset bundle: ' + id);
    visiting.add(id);
    for (const dep of bundle.dependencies) visit(dep);
    visiting.delete(id);
    visited.add(id);
    ordered.push(id);
  };

  for (const id of bundleIds) visit(id);
  return ordered;
}

/** Validate the entire directory before deciding which cached paths have been retired. */
export function indexManifest(manifest: AssetManifest) {
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || !manifest.files.length ||
      !manifest.bundles || !Number.isSafeInteger(manifest.maxSingleFileBytes) || manifest.maxSingleFileBytes <= 0) {
    throw new AssetIntegrityError('Invalid asset manifest format');
  }
  const filesByPath = new Map<string, AssetFileEntry>();
  const filesByBundle = new Map<string, AssetFileEntry[]>();
  const bundles = Object.entries(manifest.bundles);
  for (const [id, bundle] of bundles) {
    if (!id || bundle?.id !== id || !Array.isArray(bundle.dependencies)) {
      throw new AssetIntegrityError('Invalid bundle: ' + id);
    }
    filesByBundle.set(id, []);
  }
  let totalBytes = 0;
  for (const raw of manifest.files) {
    validateEntry(raw, manifest.maxSingleFileBytes);
    const path = normalizeAssetPath(raw.path);
    if (!path || path === 'manifest.json' || filesByPath.has(path)) {
      throw new AssetIntegrityError('Invalid asset path: ' + path);
    }
    const files = filesByBundle.get(raw.bundleId);
    if (!files) throw new AssetIntegrityError('Unknown asset bundle: ' + raw.bundleId);
    const entry = { ...raw, path };
    filesByPath.set(path, entry);
    files.push(entry);
    totalBytes += entry.sizeBytes;
  }
  if (manifest.totalBytes !== totalBytes) throw new AssetIntegrityError('Invalid manifest byte count');
  for (const [id, bundle] of bundles) {
    const files = filesByBundle.get(id)!;
    if (bundle.fileCount !== files.length || bundle.totalBytes !== files.reduce((n, file) => n + file.sizeBytes, 0)) {
      throw new AssetIntegrityError('Incomplete asset bundle: ' + id);
    }
  }
  resolveDependencies(manifest, Object.keys(manifest.bundles));
  for (const key of ['arenas', 'venues'] as const) {
    const entries = manifest[key];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) throw new AssetIntegrityError('Invalid scene catalog: ' + key);
    const ids = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) {
        throw new AssetIntegrityError('Invalid scene id in ' + key);
      }
      ids.add(entry.id);
      if ((key === 'arenas' || entry.assetPath !== undefined) && !filesByPath.has(entry.assetPath ?? '')) {
        throw new AssetIntegrityError('Unknown scene asset: ' + entry.assetPath);
      }
      if ('envPath' in entry && entry.envPath !== undefined && !filesByPath.has(entry.envPath)) {
        throw new AssetIntegrityError('Unknown environment asset: ' + entry.envPath);
      }
    }
  }
  return { filesByPath, filesByBundle };
}
