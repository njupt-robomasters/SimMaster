import type { AssetCacheSummary } from '@/contracts';
import type { AssetCatalog } from './AssetCatalog';
import type { AssetStorageBackend } from './assetDb';
import { matchesAsset } from './assetIntegrity';

interface DirectorySnapshot {
  origin: string;
  manifestUrl: string;
  appVersion: string;
  generatedAtIso: string;
  storageBackend: AssetStorageBackend;
  folders: Array<{
    dirPath: string;
    cachedFiles: number;
    totalFiles: number;
    cachedBytes: number;
    totalBytes: number;
    files: Array<{
      path: string;
      sizeBytes: number;
      sha256: string;
      compression: string;
      cached: boolean;
      fullUrl: string;
    }>;
  }>;
}

export async function directorySnapshot(catalog: AssetCatalog): Promise<DirectorySnapshot> {
  const metaByPath = catalog.localBundledMode ? null : await catalog.storage.getMetaMap();

  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : catalog.assetBaseUrl;
  const toAbsoluteUrl = (relUrl: string): string => {
    if (typeof window !== 'undefined' && window.location?.href) {
      try {
        return new URL(relUrl, window.location.href).href;
      } catch {
        return relUrl;
      }
    }
    return relUrl;
  };
  const folderMap = new Map<string, DirectorySnapshot['folders'][number]>();
  const entries = catalog.manifest?.files ?? [];
  for (const file of entries) {
    const parts = file.path.split('/');
    const dirPath =
      parts.length >= 3
        ? `${parts[0]}/${parts[1]}/`
        : parts.length === 2
          ? `${parts[0]}/`
          : './';
    let folder = folderMap.get(dirPath);
    if (!folder) {
      folder = {
        dirPath,
        cachedFiles: 0,
        totalFiles: 0,
        cachedBytes: 0,
        totalBytes: 0,
        files: [],
      };
      folderMap.set(dirPath, folder);
    }
    const meta = metaByPath?.get(file.path);
    const cached = catalog.localBundledMode
      ? true
      : matchesAsset(meta, file);
    folder.totalFiles += 1;
    folder.totalBytes += file.sizeBytes;
    if (cached) {
      folder.cachedFiles += 1;
      folder.cachedBytes += file.sizeBytes;
    }
    folder.files.push({
      path: file.path,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      compression: file.compression ?? 'none',
      cached,
      fullUrl: toAbsoluteUrl(
        catalog.localBundledMode
          ? catalog.getLocalBundledUrl(file.path)
          : catalog.getAssetUrl(file.path, file.sha256),
      ),
    });
  }

  const folders = Array.from(folderMap.values()).sort((a, b) =>
    a.dirPath.localeCompare(b.dirPath),
  );
  for (const folder of folders) {
    folder.files.sort((a, b) => a.path.localeCompare(b.path));
  }

  return {
    origin,
    manifestUrl: toAbsoluteUrl(catalog.manifestUrl),
    appVersion: catalog.manifest?.appVersion ?? '',
    generatedAtIso: catalog.manifest?.generatedAtIso ?? '',
    storageBackend: catalog.storage.getBackend(),
    folders,
  };
}

export async function cacheSummary(catalog: AssetCatalog, snapshot?: boolean): Promise<AssetCacheSummary> {
  const local = catalog.localBundledMode;
  if (local && !catalog.manifest && snapshot) throw new Error('Asset manifest unavailable');
  const metaByPath = local ? null : snapshot
    ? await catalog.storage.readDiagnosticMeta()
    : await catalog.storage.getMetaMap();

  const bundles: AssetCacheSummary['bundles'] = [];
  let totalCachedBytes = 0;
  let totalCachedFiles = 0;
  if (catalog.manifest) {
    for (const bundle of Object.values(catalog.manifest.bundles)) {
      const files = catalog.filesByBundle.get(bundle.id) ?? [];
      let cachedFiles = 0;
      let cachedBytes = 0;
      for (const file of files) {
        if (local || matchesAsset(metaByPath?.get(file.path), file)) {
          cachedFiles += 1;
          cachedBytes += file.sizeBytes;
        }
      }
      if (local && !cachedBytes) cachedBytes = bundle.totalBytes;
      totalCachedFiles += cachedFiles;
      totalCachedBytes += cachedBytes;
      bundles.push({
        bundleId: bundle.id,
        cachedFiles,
        totalFiles: files.length,
        cachedBytes,
        totalBytes: local ? cachedBytes : bundle.totalBytes,
        isComplete: cachedFiles === files.length,
      });
    }
  } else if (metaByPath) {
    // Before a manifest is available, the only known bundles are the persisted records.
    const grouped = new Map<string, { files: number; bytes: number }>();
    for (const meta of metaByPath.values()) {
      totalCachedFiles += 1;
      totalCachedBytes += meta.sizeBytes;
      const entry = grouped.get(meta.bundleId) ?? { files: 0, bytes: 0 };
      entry.files += 1;
      entry.bytes += meta.sizeBytes;
      grouped.set(meta.bundleId, entry);
    }
    for (const [bundleId, stats] of grouped.entries()) {
      bundles.push({
        bundleId,
        cachedFiles: stats.files,
        totalFiles: stats.files,
        cachedBytes: stats.bytes,
        totalBytes: stats.bytes,
        isComplete: true,
      });
    }
  }

  return { totalCachedBytes, totalCachedFiles, bundles };
}
