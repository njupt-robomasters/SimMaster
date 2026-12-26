import React, { useEffect, useState } from 'react';
import { Download, FileText, Globe, Trash2 } from 'lucide-react';
import type { LogLevel } from '@/contracts';
import { useI18n, type LanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import {
  LOG_MAX_BYTES_OPTIONS,
  LOG_RETENTION_DAY_OPTIONS,
  offlineLogger,
} from '@/logging';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
} from '@/ui/arena/arenaTheme';
import { AssetCacheInspector } from '@/ui/panels/AssetCacheInspector';
import { formatByteSize } from './graphicsPresetUtils';

const LOG_LEVEL_OPTIONS: ReadonlyArray<{ value: LogLevel; label: string }> = [
  { value: 'Error', label: 'Error' },
  { value: 'Warn', label: 'Warn' },
  { value: 'Info', label: 'Info' },
  { value: 'Debug', label: 'Debug' },
];

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

function formatLogSizeCap(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (Number.isInteger(mb) && mb >= 1) return `${mb} MB`;
  return formatByteSize(bytes);
}

export interface SystemGeneralAndCacheTabProps {
  onCopyText: (text: string, toastMsg: string) => void;
}

/**
 * Tab 1 (`常规与缓存`): Interface language, configurable runtime logs (level, retention, size cap),
 * and recursive indented resource cache inspector with single-button 2-step cache clear.
 */
export function SystemGeneralAndCacheTab({ onCopyText }: SystemGeneralAndCacheTabProps) {
  const { t } = useI18n();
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

  useEffect(() => {
    if (logStats !== null) return;
    let alive = true;
    void offlineLogger
      .getStats()
      .then((stats) => {
        if (alive && useAppStore.getState().logStats === null) {
          setLogStats(stats);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [logStats, setLogStats]);

  const languageOptions: ReadonlyArray<{ value: LanguagePreference; label: string }> = [
    { value: 'auto', label: t('web.system.languageAuto') },
    { value: 'zh-CN', label: '简体中文' },
    { value: 'en-US', label: 'English' },
  ];

  const retentionOptions = LOG_RETENTION_DAY_OPTIONS.map((days) => ({
    value: days,
    label: t('web.system.logsRetentionDay', days),
  }));

  const sizeLimitOptions = LOG_MAX_BYTES_OPTIONS.map((bytes) => ({
    value: bytes,
    label: formatLogSizeCap(bytes),
  }));

  const usedBytes = logStats?.estimatedBytes ?? 0;
  const activeMaxBytes = logStats?.maxBytes ?? offlineLogger.getMaxBytes();
  const activeRetentionDays = logStats?.retentionDays ?? offlineLogger.getRetentionDays();
  const usagePct =
    activeMaxBytes > 0 ? Math.min(100, Math.max(0, (usedBytes / activeMaxBytes) * 100)) : 0;

  const handleExportLogs = async () => {
    setExportingLogs(true);
    try {
      await commands.exportDiagnosticLogsZip?.();
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '导出日志失败，请稍后重试'));
    } finally {
      setExportingLogs(false);
    }
  };

  const handleClearLogs = async () => {
    setClearingLogs(true);
    try {
      await offlineLogger.clear();
      setLogStats(await offlineLogger.getStats());
      pushToast('info', t('web.system.logsClearedToast'), 2600, 'logs:clear');
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '清理日志失败，请稍后重试'));
    } finally {
      setClearingLogs(false);
    }
  };

  const handleRetentionDaysChange = async (days: number) => {
    try {
      await offlineLogger.setRetentionDays(days);
      setLogStats(await offlineLogger.getStats());
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '保存日志保留天数失败'));
    }
  };

  const handleMaxBytesChange = async (maxBytes: number) => {
    try {
      await offlineLogger.setMaxBytes(maxBytes);
      setLogStats(await offlineLogger.getStats());
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '保存日志容量上限失败'));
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
      pushToast('error', localizeRuntimeError(err, '清理缓存失败，请稍后重试'));
      setClearingAllCaches(false);
    }
  };

  return (
    <div
      className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[0.86fr_1.14fr] gap-5 overflow-hidden"
      data-system-tab-panel="general"
    >
      {/* Left column: Interface Language + Runtime Logs */}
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
            <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
              {t('web.system.languageTitle')}
            </h2>
          </div>
          <NativeSegmentedSelector<LanguagePreference>
            height={30}
            value={language}
            options={languageOptions}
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
          data-system-runtime-logs
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-[#38C8E8]" />
              <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
                {t('web.system.logsTitle')}
              </h2>
            </div>
            <span
              className="font-mono text-[11px] text-[#7CE6FC] sm-tabular"
              data-log-storage-usage
            >
              {t('web.system.logsUsage', formatByteSize(usedBytes), formatLogSizeCap(activeMaxBytes))}
            </span>
          </div>

          {/* Slim storage occupancy bar */}
          <div className="h-[4px] w-full rounded-full overflow-hidden bg-[#080E18] border border-[#1E324A]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#00B4D8] to-[#5CE1FF] transition-all duration-200"
              style={{ width: `${usagePct > 0 ? Math.max(2, usagePct) : 0}%` }}
            />
          </div>

          <div className="space-y-2.5">
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-[#95ABC6]">
                {t('web.system.logsLevel')}
              </div>
              <NativeSegmentedSelector<LogLevel>
                height={28}
                value={logLevel}
                options={LOG_LEVEL_OPTIONS}
                onChange={setLogLevel}
              />
            </div>

            <div className="space-y-1" data-log-retention-selector>
              <div className="text-[11px] font-medium text-[#95ABC6]">
                {t('web.system.logsRetention')}
              </div>
              <NativeSegmentedSelector<number>
                height={28}
                value={activeRetentionDays}
                options={retentionOptions}
                onChange={(days) => void handleRetentionDaysChange(days)}
              />
            </div>

            <div className="space-y-1" data-log-size-limit-selector>
              <div className="text-[11px] font-medium text-[#95ABC6]">
                {t('web.system.logsSizeLimit')}
              </div>
              <NativeSegmentedSelector<number>
                height={28}
                value={activeMaxBytes}
                options={sizeLimitOptions}
                onChange={(bytes) => void handleMaxBytesChange(bytes)}
              />
            </div>
          </div>

          <div className="pt-1 flex flex-wrap items-center gap-2">
            <TacticalActionBtn
              variant="primary"
              className="py-1.5 px-3 text-[11.5px]"
              disabled={exportingLogs}
              onClick={() => void handleExportLogs()}
              data-export-logs-btn
            >
              <Download className="w-3.5 h-3.5" />
              <span>{exportingLogs ? t('web.system.logsExporting') : t('web.system.logsExport')}</span>
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="ghost"
              className="py-1.5 px-3 text-[11.5px]"
              disabled={clearingLogs}
              onClick={() => void handleClearLogs()}
              data-clear-logs-btn
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{t('web.system.logsClear')}</span>
            </TacticalActionBtn>
          </div>
        </ArenaChamferFrame>
      </div>

      {/* Right column: Recursive Indented Resource Cache Tree */}
      <div className="min-h-0 flex flex-col overflow-hidden">
        <AssetCacheInspector
          assetCacheSummary={assetCacheSummary}
          clearingAllCaches={clearingAllCaches}
          onRefreshManifest={() => void commands.refreshAssetManifest?.()}
          onClearAllWebCaches={() => void handleClearAllWebCaches()}
          onCopyUrl={(url) => onCopyText(url, t('web.system.assetUrlCopiedToast'))}
        />
      </div>
    </div>
  );
}
