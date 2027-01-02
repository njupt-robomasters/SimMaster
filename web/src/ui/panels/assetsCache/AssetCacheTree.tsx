import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Folder, FolderOpen } from 'lucide-react';
import { useI18n } from '@/i18n';
import { copyTextToClipboard } from '@/ui/common/clipboard';
import type { AssetDirTreeRoot, AssetTreeFile, AssetTreeFolder } from './cacheDirectory';
import { formatBytes } from './cacheFormat';

function DepthGuides({ depth }: { depth: number }) {
  if (depth <= 0) return null;
  return (
    <>
      {Array.from({ length: depth }, (_, i) => (
        <span
          key={i}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 w-px bg-[#21354D]/80"
          style={{ left: `${i * 14 + 14}px` }}
        />
      ))}
    </>
  );
}

function AssetFileRow({
  file,
  depth,
  copiedPath,
  copyTitle,
  copyAria,
  onCopy,
}: {
  file: AssetTreeFile;
  depth: number;
  copiedPath: string | null;
  copyTitle: string;
  copyAria: string;
  onCopy: (p: string, url: string) => void;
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
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            file.cached ? 'bg-[#36D97C]' : 'bg-[#465E79]'
          }`}
        />
        <span className="text-[#C8DAEC] truncate" title={file.path}>
          {file.name}
        </span>
        {file.compression !== 'none' && (
          <span className="px-1 rounded bg-[#142336] text-[#7CE6FC] text-[9.5px] shrink-0">
            {file.compression}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0 text-[#7F98B5]">
        <span>{formatBytes(file.sizeBytes)}</span>
        <span className="text-[#5F7896]">{file.sha256.slice(0, 8)}</span>
        <button
          type="button"
          onClick={() => onCopy(file.path, file.fullUrl)}
          className="p-0.5 rounded hover:bg-[#192B40] text-[#8DA6C2] hover:text-[#7CE6FC] cursor-pointer"
          title={copyTitle}
          aria-label={copyAria}
        >
          {copiedPath === file.path ? (
            <Check className="w-3 h-3 text-[#36D97C]" />
          ) : (
            <Copy className="w-3 h-3" />
          )}
        </button>
      </div>
    </div>
  );
}

function AssetFolderNode({
  folder, isOpen, onToggle, children,
}: {
  folder: AssetTreeFolder;
  isOpen: boolean;
  onToggle: (dirPath: string) => void;
  children: ReactNode;
}) {
  const pct =
    folder.totalBytes > 0
      ? Math.min(100, Math.round((folder.cachedBytes / folder.totalBytes) * 100))
      : 100;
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
          {isOpen ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#7CE6FC]" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[#6F88A6]" />
          )}
          {isOpen ? (
            <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" />
          ) : (
            <Folder className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" />
          )}
          <span className="truncate font-semibold">{folder.name}</span>
        </span>
        <span className="flex items-center gap-2 shrink-0 font-mono text-[10.5px]">
          <span className="text-[#8FA5BF]">
            {formatBytes(folder.cachedBytes)} / {formatBytes(folder.totalBytes)}
          </span>
          <span
            className={`px-1.5 py-0.5 rounded-[2px] text-[10px] ${
              complete
                ? 'bg-[#2ECC71]/16 text-[#7CF0A8]'
                : folder.cachedFiles > 0
                  ? 'bg-[#00B4D8]/16 text-[#7CE6FC]'
                  : 'bg-[#1B293D] text-[#7D95B2]'
            }`}
          >
            {folder.cachedFiles}/{folder.totalFiles} · {pct}%
          </span>
        </span>
      </button>
      {isOpen && <div>{children}</div>}
    </div>
  );
}

export function AssetCacheTree({
  tree, onCopyUrl,
}: {
  tree: AssetDirTreeRoot;
  onCopyUrl?: (url: string) => void;
}) {
  const { t } = useI18n();
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const toggleDir = (dirPath: string) =>
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  const handleCopy = (filePath: string, fullUrl: string) => {
    if (onCopyUrl) onCopyUrl(fullUrl);
    else void copyTextToClipboard(fullUrl).catch(() => {});
    setCopiedPath(filePath);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedPath((cur) => (cur === filePath ? null : cur));
    }, 1400);
  };

  function renderRows(directory: AssetDirTreeRoot, depth: number): ReactNode {
    return (
      <>
        {directory.subfolders.map((folder) => {
          const isOpen = Boolean(expandedDirs[folder.path]);
          return (
            <AssetFolderNode key={folder.path} folder={folder} isOpen={isOpen} onToggle={toggleDir}>
              {isOpen && renderRows(folder, folder.depth + 1)}
            </AssetFolderNode>
          );
        })}
        {directory.files.map((file) => (
          <AssetFileRow
            key={file.path}
            file={file}
            depth={depth}
            copiedPath={copiedPath}
            copyTitle={t('web.cache.copyUrlTitle', file.fullUrl)}
            copyAria={t('web.cache.copyUrlAria', file.name)}
            onCopy={handleCopy}
          />
        ))}
      </>
    );
  }

  return (
    <div
      className="flex-1 min-h-[180px] overflow-y-auto sm-scroll rounded-[4px] border border-[#22354D] bg-[#070C15]/85"
      data-asset-tree
    >
      {tree.subfolders.length === 0 && tree.files.length === 0 ? (
        <div className="px-3 py-6 text-center text-[11.5px] text-[#7D95B2]">
          {t('web.cache.empty')}
        </div>
      ) : (
        renderRows(tree, 0)
      )}
    </div>
  );
}
