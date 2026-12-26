import React, { useState } from 'react';
import { Download, FileText, Globe, Trash2 } from 'lucide-react';
import type { LogLevel } from '@/contracts';
import type { LanguagePreference } from '@/i18n';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
} from '@/ui/arena/arenaTheme';
import { AssetCacheInspector } from '@/ui/panels/AssetCacheInspector';
import { formatByteSize } from './graphicsPresetUtils';

const LANGUAGE_OPTIONS: ReadonlyArray<{ value: LanguagePreference; label: string }> = [
  { value: 'auto', label: '跟随系统' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English' },
];

const LOG_LEVEL_OPTIONS: ReadonlyArray<{ value: LogLevel; label: string }> = [
  { value: 'Error', label: 'Error' },
  { value: 'Warn', label: 'Warn' },
  { value: 'Info', label: 'Info' },
  { value: 'Debug', label: 'Debug' },
];

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

export interface SystemGeneralAndCacheTabProps {
  onCopyText: (text: string, toastMsg: string) => void;
}

/**
 * Tab 1 (`常规与缓存`): Interface language, offline diagnostic logs,
 * and recursive indented offline asset cache inspector.
 */
export function SystemGeneralAndCacheTab({ onCopyText }: SystemGeneralAndCacheTabProps) {
  const language = useAppStore((s) => s.language);
  const setLanguage = useAppStore((s) => s.setLanguage);
  const logLevel = useAppStore((s) => s.logLevel);
  const setLogLevel = useAppStore((s) => s.setLogLevel);
  const logStats = useAppStore((s) => s.logStats);
  const setLogStats = useAppStore((s) => s.setLogStats);
  const assetCacheSummary = useAppStore((s) => s.assetCacheSummary);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const [exportingLogs, setExportingLogs] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [clearingAllCaches, setClearingAllCaches] = useState(false);

  const handleExportLogs = async () => {
    setExportingLogs(true);
    try {
      await commands.exportDiagnosticLogsZip?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setExportingLogs(false);
    }
  };

  const handleClearLogs = async () => {
    setClearingLogs(true);
    try {
      await offlineLogger.clear();
      setLogStats(await offlineLogger.getStats());
      pushToast('info', '已清空本地离线日志');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setClearingLogs(false);
    }
  };

  const handleClearAllWebCaches = async () => {
    setClearingAllCaches(true);
    try {
      await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: true,
      });
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
      setClearingAllCaches(false);
    }
  };

  return (
    <div
      className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[0.86fr_1.14fr] gap-5 overflow-hidden"
      data-system-tab-panel="general"
    >
      {/* Left column: Interface Language + Offline Diagnostic Logs */}
      <div className="min-h-0 overflow-y-auto sm-scroll pr-1 space-y-4">
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor={SM_THEME.blue}
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-2.5"
        >
          <div className="flex items-center gap-2">
            <Globe className="w-4 h-4 text-[#38C8E8]" />
            <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">界面语言</h2>
          </div>
          <NativeSegmentedSelector<LanguagePreference>
            height={30}
            value={language}
            options={LANGUAGE_OPTIONS}
            onChange={setLanguage}
          />
        </ArenaChamferFrame>

        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor="#38C8E8"
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-system-offline-logs
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-[#38C8E8]" />
              <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">离线日志</h2>
            </div>
            <div className="flex items-center gap-2">
              <TacticalActionBtn
                variant="primary"
                className="py-1 px-2.5 text-[11px]"
                disabled={exportingLogs}
                onClick={() => void handleExportLogs()}
                data-export-logs-btn
              >
                <Download className="w-3 h-3" />
                <span>{exportingLogs ? '打包中…' : '导出诊断包 (ZIP)'}</span>
              </TacticalActionBtn>
              <TacticalActionBtn
                variant="ghost"
                className="py-1 px-2.5 text-[11px]"
                disabled={clearingLogs}
                onClick={() => void handleClearLogs()}
                data-clear-logs-btn
              >
                <Trash2 className="w-3 h-3" />
                <span>清空日志</span>
              </TacticalActionBtn>
            </div>
          </div>

          <NativeSegmentedSelector<LogLevel>
            height={28}
            value={logLevel}
            options={LOG_LEVEL_OPTIONS}
            onChange={setLogLevel}
          />

          <div className="grid grid-cols-3 gap-2 font-mono text-[10.8px]">
            <div className="px-2.5 py-1.5 rounded bg-[#070B12]/80 border border-[#22354D]">
              <div className="text-[#7A93B0]">本地日志条数</div>
              <div className="text-[#DCE8F5] font-semibold" data-log-record-count>
                {logStats?.totalRecords ?? 0}
              </div>
            </div>
            <div className="px-2.5 py-1.5 rounded bg-[#070B12]/80 border border-[#22354D]">
              <div className="text-[#7A93B0]">占用空间</div>
              <div className="text-[#7CE6FC] font-semibold">
                {logStats ? formatByteSize(logStats.estimatedBytes) : '0 B'}
              </div>
            </div>
            <div className="px-2.5 py-1.5 rounded bg-[#070B12]/80 border border-[#22354D]">
              <div className="text-[#7A93B0]">保留周期</div>
              <div className="text-[#DCE8F5] font-semibold">
                {logStats ? `${logStats.retentionDays} 天` : '7 天'}
              </div>
            </div>
          </div>
        </ArenaChamferFrame>
      </div>

      {/* Right column: Recursive Indented Offline Asset Tree */}
      <div className="min-h-0 flex flex-col overflow-hidden">
        <AssetCacheInspector
          assetCacheSummary={assetCacheSummary}
          clearingAllCaches={clearingAllCaches}
          onRefreshManifest={() => void commands.refreshAssetManifest?.()}
          onClearAssetCache={() => void commands.clearAssetCache?.()}
          onClearAllWebCaches={() => void handleClearAllWebCaches()}
          onCopyUrl={(url) => onCopyText(url, '已复制资产下载地址')}
        />
      </div>
    </div>
  );
}
