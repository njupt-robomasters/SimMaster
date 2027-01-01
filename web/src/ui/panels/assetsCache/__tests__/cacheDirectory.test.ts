import { describe, expect, it } from 'vitest';
import type { AssetCacheSummary } from '@/contracts';
import { buildAssetDirTree, getCacheTotals, type RawFile } from '../cacheDirectory';
import { formatBytes, formatCompactBytes, formatInlineAssetPath } from '../cacheFormat';

function file(path: string, sizeBytes: number, cached: boolean): RawFile {
  return { path, sizeBytes, cached, fullUrl: '/assets/' + path, compression: 'none', sha256: 'abcd' };
}

const summary: AssetCacheSummary = {
  bundles: [
    { bundleId: 'core', totalFiles: 2, cachedFiles: 2, totalBytes: 120, cachedBytes: 120, isComplete: true },
    { bundleId: 'arena', totalFiles: 3, cachedFiles: 1, totalBytes: 200, cachedBytes: 60, isComplete: false },
  ],
  totalCachedBytes: 160,
  totalCachedFiles: 2,
};

describe('asset cache directory', () => {
  it('uses aggregate cache counts until directory records arrive, then ignores a stale summary', () => {
    const empty = buildAssetDirTree([]);
    expect(getCacheTotals(empty, null)).toMatchObject({ allCached: false, missingBytes: 0 });
    expect(getCacheTotals(empty, summary)).toEqual({
      totalFiles: 5, cachedFiles: 2, totalBytes: 320, cachedBytes: 160, missingBytes: 160, allCached: false,
    });
    const tree = buildAssetDirTree([file('root.bin', 0, true), file('data/a.bin', 24, true)]);
    expect(getCacheTotals(tree, summary)).toEqual({
      totalFiles: 2, cachedFiles: 2, totalBytes: 24, cachedBytes: 24, missingBytes: 0, allCached: true,
    });
  });

  it('normalizes directory separators without changing the source file path used for copying', () => {
    const tree = buildAssetDirTree([
      file('/data//props/b.glb', 12, true),
      file('data/props/a.glb', 18, false),
      file('///', 128, true),
    ]);
    const folder = tree.subfolders[0].subfolders[0];
    expect(folder).toMatchObject({ path: 'data/props/', depth: 1, cachedBytes: 12, totalBytes: 30 });
    expect(folder.files.map(item => item.name)).toEqual(['a.glb', 'b.glb']);
    expect(folder.files[1].path).toBe('/data//props/b.glb');
    expect(tree.totalFiles).toBe(2);
  });

  it('keeps separate compact and full sizes and shows a single assets prefix in the progress bar', () => {
    expect(formatBytes(12.5 * 1024 ** 2)).toBe('12.50 MB');
    expect(formatCompactBytes(12.5 * 1024 ** 2)).toBe('12.5 MB');
    expect(formatInlineAssetPath(' .\\assets\\场地 1\\a.glb ')).toBe('assets/场地 1/a.glb');
    expect(formatInlineAssetPath('/assets/a.glb')).toBe('assets/a.glb');
    expect(formatInlineAssetPath('a.glb')).toBe('assets/a.glb');
    expect(formatInlineAssetPath(undefined)).toBe('');
  });
});
