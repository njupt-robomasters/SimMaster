import type { AssetCacheSummary } from '@/contracts';

export interface AssetTreeFile {
  path: string;
  name: string;
  sizeBytes: number;
  sha256: string;
  compression: string;
  cached: boolean;
  fullUrl: string;
}

export interface AssetTreeFolder extends AssetDirTreeRoot {
  path: string;
  name: string;
  depth: number;
}

export interface AssetDirTreeRoot {
  subfolders: AssetTreeFolder[];
  files: AssetTreeFile[];
  cachedFiles: number;
  totalFiles: number;
  cachedBytes: number;
  totalBytes: number;
}

export type RawFile = Omit<AssetTreeFile, 'name'>;

/** Builds a recursive nested directory tree from manifest relative file paths. */
export function buildAssetDirTree(rawFiles: ReadonlyArray<RawFile>): AssetDirTreeRoot {
  interface Node extends Omit<AssetTreeFolder, 'subfolders'> {
    subMap: Map<string, Node>;
  }
  const makeNode = (path: string, name: string, depth: number): Node => ({
    path,
    name,
    depth,
    cachedFiles: 0,
    totalFiles: 0,
    cachedBytes: 0,
    totalBytes: 0,
    subMap: new Map(),
    files: [],
  });
  const root = makeNode('', '', -1);

  for (const file of rawFiles) {
    const parts = file.path
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .split('/')
      .filter(Boolean);
    if (parts.length === 0) continue;
    const bytes = Math.max(0, file.sizeBytes || 0);
    const bump = (n: Node) => {
      n.totalFiles += 1;
      n.totalBytes += bytes;
      if (file.cached) {
        n.cachedFiles += 1;
        n.cachedBytes += bytes;
      }
    };
    bump(root);
    let cur = root;
    const dirs = parts.slice(0, -1);
    for (let i = 0; i < dirs.length; i += 1) {
      const seg = dirs[i];
      let next = cur.subMap.get(seg);
      if (!next) {
        next = makeNode(`${dirs.slice(0, i + 1).join('/')}/`, `${seg}/`, i);
        cur.subMap.set(seg, next);
      }
      bump(next);
      cur = next;
    }
    cur.files.push({ ...file, name: parts[parts.length - 1] });
  }

  const finalize = (n: Node): AssetTreeFolder => ({
    path: n.path,
    name: n.name,
    depth: n.depth,
    cachedFiles: n.cachedFiles,
    totalFiles: n.totalFiles,
    cachedBytes: n.cachedBytes,
    totalBytes: n.totalBytes,
    subfolders: Array.from(n.subMap.values())
      .map(finalize)
      .sort((a, b) => a.name.localeCompare(b.name)),
    files: [...n.files].sort((a, b) => a.name.localeCompare(b.name)),
  });

  return {
    subfolders: Array.from(root.subMap.values())
      .map(finalize)
      .sort((a, b) => a.name.localeCompare(b.name)),
    files: [...root.files].sort((a, b) => a.name.localeCompare(b.name)),
    cachedFiles: root.cachedFiles,
    totalFiles: root.totalFiles,
    cachedBytes: root.cachedBytes,
    totalBytes: root.totalBytes,
  };
}

/** The directory is authoritative once available. Use bundle totals while its snapshot is loading. */
export function getCacheTotals(tree: AssetDirTreeRoot, summary: AssetCacheSummary | null) {
  let { totalFiles, cachedFiles, totalBytes, cachedBytes } = tree;
  if (totalFiles === 0) {
    for (const bundle of summary?.bundles ?? []) {
      totalFiles += Math.max(0, bundle.totalFiles);
      cachedFiles += Math.max(0, bundle.cachedFiles);
      totalBytes += Math.max(0, bundle.totalBytes);
      cachedBytes += Math.max(0, bundle.cachedBytes);
    }
    cachedFiles = summary?.totalCachedFiles ?? cachedFiles;
    cachedBytes = summary?.totalCachedBytes ?? cachedBytes;
  }
  return {
    totalFiles,
    cachedFiles,
    totalBytes,
    cachedBytes,
    missingBytes: Math.max(0, totalBytes - cachedBytes),
    allCached: totalFiles > 0 && cachedFiles >= totalFiles,
  };
}
