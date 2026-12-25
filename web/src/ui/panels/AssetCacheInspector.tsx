import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Folder, FolderOpen, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import type { AssetCacheSummary } from '@/contracts';
import { assetManager } from '@/assets';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena';

export interface AssetTreeFile {
  path: string; name: string; sizeBytes: number; sha256: string; compression: string; cached: boolean; fullUrl: string;
}

export interface AssetTreeFolder {
  path: string; name: string; depth: number;
  cachedFiles: number; totalFiles: number; cachedBytes: number; totalBytes: number;
  subfolders: AssetTreeFolder[]; files: AssetTreeFile[];
}

export interface AssetDirTreeRoot {
  subfolders: AssetTreeFolder[]; files: AssetTreeFile[];
  cachedFiles: number; totalFiles: number; cachedBytes: number; totalBytes: number;
}

type RawFile = Omit<AssetTreeFile, 'name'>;

export interface AssetCacheInspectorProps {
  assetCacheSummary: AssetCacheSummary | null;
  clearingAllCaches: boolean;
  onRefreshManifest: () => void;
  onClearAssetCache: () => void;
  onClearAllWebCaches: () => void;
  onCopyUrl?: (url: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Builds a recursive nested directory tree from manifest relative file paths. */
export function buildAssetDirTree(rawFiles: ReadonlyArray<RawFile>): AssetDirTreeRoot {
  interface Node {
    path: string; name: string; depth: number;
    cachedFiles: number; totalFiles: number; cachedBytes: number; totalBytes: number;
    subMap: Map<string, Node>; files: AssetTreeFile[];
  }
  const makeNode = (path: string, name: string, depth: number): Node => ({
    path, name, depth, cachedFiles: 0, totalFiles: 0, cachedBytes: 0, totalBytes: 0,
    subMap: new Map(), files: [],
  });
  const root = makeNode('', '', -1);

  for (const file of rawFiles) {
    const parts = file.path.replace(/^\/+/, '').replace(/\/+/g, '/').split('/').filter(Boolean);
    if (parts.length === 0) continue;
    const bytes = Math.max(0, file.sizeBytes || 0);
    const bump = (n: Node) => {
      n.totalFiles += 1;
      n.totalBytes += bytes;
      if (file.cached) { n.cachedFiles += 1; n.cachedBytes += bytes; }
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
    path: n.path, name: n.name, depth: n.depth,
    cachedFiles: n.cachedFiles, totalFiles: n.totalFiles,
    cachedBytes: n.cachedBytes, totalBytes: n.totalBytes,
    subfolders: Array.from(n.subMap.values()).map(finalize).sort((a, b) => a.name.localeCompare(b.name)),
    files: [...n.files].sort((a, b) => a.name.localeCompare(b.name)),
  });

  return {
    subfolders: Array.from(root.subMap.values()).map(finalize).sort((a, b) => a.name.localeCompare(b.name)),
    files: [...root.files].sort((a, b) => a.name.localeCompare(b.name)),
    cachedFiles: root.cachedFiles, totalFiles: root.totalFiles,
    cachedBytes: root.cachedBytes, totalBytes: root.totalBytes,
  };
}

function DepthGuides({ depth }: { depth: number }) {
  if (depth <= 0) return null;
  return (
    <>
      {Array.from({ length: depth }, (_, i) => (
        <span key={i} aria-hidden="true" className="pointer-events-none absolute top-0 bottom-0 w-px bg-[#21354D]/80" style={{ left: `${i * 14 + 14}px` }} />
      ))}
    </>
  );
}

function AssetFileRow({
  file, depth, copiedPath, onCopy,
}: {
  file: AssetTreeFile; depth: number; copiedPath: string | null; onCopy: (p: string, url: string) => void;
}) {
  return (
    <div
      data-asset-file={file.path}
      data-depth={depth}
      style={{ paddingLeft: `${depth * 14 + 10}px` }}
      className="relative pr-2.5 py-1 flex items-center justify-between gap-2 font-mono text-[10.5px] hover:bg-[#0E1A2A]/75 border-t border-[#142234]/75"
    >
      <DepthGuides depth={depth} />
      <div className="flex items-center gap-1.5 min-w-0">
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${file.cached ? 'bg-[#36D97C]' : 'bg-[#465E79]'}`} />
        <span className="text-[#C8DAEC] truncate" title={file.path}>{file.name}</span>
        {file.compression !== 'none' && (
          <span className="px-1 rounded bg-[#142336] text-[#7CE6FC] text-[9.5px] shrink-0">{file.compression}</span>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0 text-[#7F98B5]">
        <span>{formatBytes(file.sizeBytes)}</span>
        <span className="text-[#5F7896]">{file.sha256.slice(0, 8)}</span>
        <button
          type="button"
          onClick={() => onCopy(file.path, file.fullUrl)}
          className="p-0.5 rounded hover:bg-[#192B40] text-[#8DA6C2] hover:text-[#7CE6FC] cursor-pointer"
          title={`复制下载地址：${file.fullUrl}`}
          aria-label={`复制 ${file.name} 地址`}
        >
          {copiedPath === file.path ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
        </button>
      </div>
    </div>
  );
}

function AssetFolderNode({
  folder, expandedDirs, copiedPath, onToggle, onCopy,
}: {
  folder: AssetTreeFolder; expandedDirs: Record<string, boolean>; copiedPath: string | null;
  onToggle: (dirPath: string) => void; onCopy: (p: string, url: string) => void;
}) {
  const isOpen = Boolean(expandedDirs[folder.path]);
  const pct = folder.totalBytes > 0 ? Math.min(100, Math.round((folder.cachedBytes / folder.totalBytes) * 100)) : 100;
  const complete = folder.totalFiles > 0 && folder.cachedFiles === folder.totalFiles;

  return (
    <div>
      <button
        type="button"
        onClick={() => onToggle(folder.path)}
        aria-expanded={isOpen}
        data-asset-folder={folder.path}
        data-depth={folder.depth}
        style={{ paddingLeft: `${folder.depth * 14 + 8}px` }}
        className="relative w-full pr-2.5 py-1.5 flex items-center justify-between gap-2 text-left hover:bg-[#112033]/85 cursor-pointer transition-colors border-t border-[#1A2B40]/80 first:border-t-0"
      >
        <DepthGuides depth={folder.depth} />
        <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11.2px] text-[#DCE8F5]">
          {isOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#7CE6FC]" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[#6F88A6]" />}
          {isOpen ? <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" /> : <Folder className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" />}
          <span className="truncate font-semibold">{folder.name}</span>
        </span>
        <span className="flex items-center gap-2 shrink-0 font-mono text-[10.5px]">
          <span className="text-[#8FA5BF]">{formatBytes(folder.cachedBytes)} / {formatBytes(folder.totalBytes)}</span>
          <span className={`px-1.5 py-0.5 rounded-[2px] text-[10px] ${complete ? 'bg-[#2ECC71]/16 text-[#7CF0A8]' : folder.cachedFiles > 0 ? 'bg-[#00B4D8]/16 text-[#7CE6FC]' : 'bg-[#1B293D] text-[#7D95B2]'}`}>
            {folder.cachedFiles}/{folder.totalFiles} · {pct}%
          </span>
        </span>
      </button>
      {isOpen && (
        <div>
          {folder.subfolders.map((sub) => (
            <AssetFolderNode key={sub.path} folder={sub} expandedDirs={expandedDirs} copiedPath={copiedPath} onToggle={onToggle} onCopy={onCopy} />
          ))}
          {folder.files.map((file) => (
            <AssetFileRow key={file.path} file={file} depth={folder.depth + 1} copiedPath={copiedPath} onCopy={onCopy} />
          ))}
        </div>
      )}
    </div>
  );
}

export function AssetCacheInspector({
  assetCacheSummary, clearingAllCaches, onRefreshManifest, onClearAssetCache, onClearAllWebCaches, onCopyUrl,
}: AssetCacheInspectorProps) {
  const [rawFiles, setRawFiles] = useState<RawFile[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void assetManager.getAssetDirectorySnapshot().then((snap) => {
      if (alive) setRawFiles(snap.folders.flatMap((f) => f.files));
    }).catch(() => {});
    return () => { alive = false; };
  }, [assetCacheSummary]);

  const tree = useMemo(() => buildAssetDirTree(rawFiles), [rawFiles]);
  const toggleDir = (dirPath: string) => setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  const handleCopy = (filePath: string, fullUrl: string) => {
    if (onCopyUrl) onCopyUrl(fullUrl);
    else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) void navigator.clipboard.writeText(fullUrl).catch(() => {});
    setCopiedPath(filePath);
    window.setTimeout(() => setCopiedPath((cur) => (cur === filePath ? null : cur)), 1400);
  };

  const cachedBytes = assetCacheSummary?.totalCachedBytes ?? tree.cachedBytes;
  const cachedFiles = assetCacheSummary?.totalCachedFiles ?? tree.cachedFiles;

  return (
    <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue} surfaceColor="rgba(12, 20, 33, 0.84)" borderColor="#2B405A" className="p-4 flex flex-col gap-3 flex-1 min-h-0" data-asset-cache-inspector>
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div>
          <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">离线资产</h2>
          <div className="font-mono text-[11px] text-[#95ABC6]">{`已缓存 ${formatBytes(cachedBytes)} · ${cachedFiles} 个文件`}</div>
        </div>
        <div className="flex items-center gap-2">
          <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" onClick={onRefreshManifest}>
            <RefreshCw className="w-3 h-3" />校验更新
          </TacticalActionBtn>
          <TacticalActionBtn variant="danger" className="py-1 px-2.5 text-[11px]" onClick={onClearAssetCache}>
            <Trash2 className="w-3 h-3" />清空资产
          </TacticalActionBtn>
        </div>
      </div>

      <div className="flex-1 min-h-[180px] overflow-y-auto sm-scroll rounded-[4px] border border-[#22354D] bg-[#070C15]/85" data-asset-tree>
        {tree.subfolders.length === 0 && tree.files.length === 0 ? (
          <div className="px-3 py-6 text-center text-[11.5px] text-[#7D95B2]">暂无离线资产清单条目</div>
        ) : (
          <>
            {tree.subfolders.map((folder) => (
              <AssetFolderNode key={folder.path} folder={folder} expandedDirs={expandedDirs} copiedPath={copiedPath} onToggle={toggleDir} onCopy={handleCopy} />
            ))}
            {tree.files.map((file) => (
              <AssetFileRow key={file.path} file={file} depth={0} copiedPath={copiedPath} onCopy={handleCopy} />
            ))}
          </>
        )}
      </div>

      <div className="pt-2.5 border-t border-[#22354D] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 text-[11.2px] text-[#B8CCE0] min-w-0">
          <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[#36D97C]" />
          <span className="truncate">清理全部网页缓存并刷新（自动保留身份私钥）</span>
        </div>
        <TacticalActionBtn variant="danger" className="py-1.5 px-3 text-[11px] shrink-0" disabled={clearingAllCaches} onClick={onClearAllWebCaches} data-clear-all-web-caches-btn>
          <RefreshCw className={`w-3 h-3 ${clearingAllCaches ? 'animate-spin' : ''}`} />
          <span>{clearingAllCaches ? '正在清理…' : '清空全部网页缓存'}</span>
        </TacticalActionBtn>
      </div>
    </ArenaChamferFrame>
  );
}
