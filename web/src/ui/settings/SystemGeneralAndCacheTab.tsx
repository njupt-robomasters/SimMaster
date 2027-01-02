import { AudioVolumeControls } from './AudioVolumeControls';
import { useEffect, useRef, useState } from 'react';
import { Download, FileText, Globe, Trash2 } from 'lucide-react';
import type { LogLevel } from '@/contracts';
import { assetManager } from '@/assets';
import { useI18n, type LanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import {
  resolveClearCacheOutcome,
  schedulePostClearCacheReload,
} from './cacheClearFeedback';
import {
  clampLogMaxMb,
  clampLogRetentionDays,
  LOG_MAX_MB_MAX,
  LOG_MAX_MB_MIN,
  LOG_RETENTION_DAYS_MAX,
  LOG_RETENTION_DAYS_MIN,
  logUserAction,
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
const BYTES_PER_MB = 1024 * 1024;

function formatLogSizeCap(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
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
  const { t, language: activeLanguage } = useI18n();
  const isEn = activeLanguage === 'en-US';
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

  const usedBytes = logStats?.estimatedBytes ?? 0;
  const activeMaxBytes = logStats?.maxBytes ?? offlineLogger.getMaxBytes();
  const activeMaxMb = clampLogMaxMb(activeMaxBytes / BYTES_PER_MB);
  const activeRetentionDays = clampLogRetentionDays(
    logStats?.retentionDays ?? offlineLogger.getRetentionDays(),
  );

  const [retentionDraft, setRetentionDraft] = useState(() => String(activeRetentionDays));
  const [maxMbDraft, setMaxMbDraft] = useState(() => String(activeMaxMb));
  const lastCommittedRetentionRef = useRef(activeRetentionDays);
  const lastCommittedMaxMbRef = useRef(activeMaxMb);
  const retentionInFlightRef = useRef<number | null>(null);
  const maxMbInFlightRef = useRef<number | null>(null);
  const suppressRetentionBlurRef = useRef(false);
  const suppressMaxMbBlurRef = useRef(false);

  useEffect(() => {
    lastCommittedRetentionRef.current = activeRetentionDays;
    setRetentionDraft(String(activeRetentionDays));
  }, [activeRetentionDays]);

  useEffect(() => {
    lastCommittedMaxMbRef.current = activeMaxMb;
    setMaxMbDraft(String(activeMaxMb));
  }, [activeMaxMb]);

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

  const usagePct =
    activeMaxBytes > 0 ? Math.min(100, Math.max(0, (usedBytes / activeMaxBytes) * 100)) : 0;

  const handleExportLogs = async () => {
    setExportingLogs(true);
    try {
      await commands.exportDiagnosticLogsZip?.();
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, t('web.system.exportLogsFailed'), activeLanguage));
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
      pushToast('error', localizeRuntimeError(err, t('web.system.clearLogsFailed'), activeLanguage));
    } finally {
      setClearingLogs(false);
    }
  };

  const commitRetentionDraft = async (rawOverride?: string) => {
    const raw = (rawOverride ?? retentionDraft).trim();
    if (!raw) {
      setRetentionDraft(String(lastCommittedRetentionRef.current));
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      setRetentionDraft(String(lastCommittedRetentionRef.current));
      return;
    }
    const clamped = clampLogRetentionDays(parsed);
    setRetentionDraft(String(clamped));
    if (clamped === lastCommittedRetentionRef.current || retentionInFlightRef.current === clamped) {
      return;
    }
    retentionInFlightRef.current = clamped;
    try {
      await offlineLogger.setRetentionDays(clamped);
      lastCommittedRetentionRef.current = clamped;
      commands.syncLogPolicy?.({ retentionDays: clamped });
      logUserAction('logs.policy', { retentionDays: clamped });
      setLogStats(await offlineLogger.getStats());
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, t('web.system.saveRetentionFailed'), activeLanguage));
    } finally {
      if (retentionInFlightRef.current === clamped) {
        retentionInFlightRef.current = null;
      }
    }
  };

  const commitMaxMbDraft = async (rawOverride?: string) => {
    const raw = (rawOverride ?? maxMbDraft).trim();
    if (!raw) {
      setMaxMbDraft(String(lastCommittedMaxMbRef.current));
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      setMaxMbDraft(String(lastCommittedMaxMbRef.current));
      return;
    }
    const clampedMb = clampLogMaxMb(parsed);
    setMaxMbDraft(String(clampedMb));
    if (clampedMb === lastCommittedMaxMbRef.current || maxMbInFlightRef.current === clampedMb) {
      return;
    }
    maxMbInFlightRef.current = clampedMb;
    const maxBytes = clampedMb * BYTES_PER_MB;
    try {
      await offlineLogger.setMaxBytes(maxBytes);
      lastCommittedMaxMbRef.current = clampedMb;
      commands.syncLogPolicy?.({ maxBytes });
      logUserAction('logs.policy', { maxMb: clampedMb });
      setLogStats(await offlineLogger.getStats());
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, t('web.system.saveSizeLimitFailed'), activeLanguage));
    } finally {
      if (maxMbInFlightRef.current === clampedMb) {
        maxMbInFlightRef.current = null;
      }
    }
  };

  const handleClearAllWebCaches = async () => {
    setClearingAllCaches(true);
    try {
      logUserAction('cache.clear', { scope: 'all-non-identity' });
      const result = await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: false,
      });
      const refreshedSummary = await assetManager.getCacheSummary().catch(() => null);
      useAppStore.getState().setAssetCacheSummary(refreshedSummary);
      const outcome = resolveClearCacheOutcome(result, t, isEn);
      pushToast(outcome.kind, outcome.message, outcome.shouldReload ? 3200 : 4800, 'asset:cache');
      if (outcome.shouldReload) {
        schedulePostClearCacheReload();
      }
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, t('web.system.clearCacheFailed'), activeLanguage));
    } finally {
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
          accentColor={SM_THEME.blue}
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
        >
          <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">{t('web.audio.title')}</h2>
          <AudioVolumeControls />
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

            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1" data-log-retention-selector>
                <div className="flex items-center justify-between gap-1 text-[11px]">
                  <span className="font-medium text-[#95ABC6]">
                    {t('web.system.logsRetention')}
                  </span>
                  <span className="font-mono text-[10px] text-[#607A99] sm-tabular">
                    {LOG_RETENTION_DAYS_MIN}–{LOG_RETENTION_DAYS_MAX}
                  </span>
                </div>
                <div className="h-[30px] px-2.5 rounded bg-[#070E1A] border border-[#2A3F5B] focus-within:border-[#38C8E8] flex items-center justify-between gap-2 transition-colors">
                  <input
                    type="number"
                    inputMode="numeric"
                    min={LOG_RETENTION_DAYS_MIN}
                    max={LOG_RETENTION_DAYS_MAX}
                    step={1}
                    value={retentionDraft}
                    onChange={(e) => setRetentionDraft(e.target.value)}
                    onBlur={(e) => {
                      if (suppressRetentionBlurRef.current) {
                        suppressRetentionBlurRef.current = false;
                        return;
                      }
                      void commitRetentionDraft(e.currentTarget.value);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const val = e.currentTarget.value;
                        suppressRetentionBlurRef.current = true;
                        e.currentTarget.blur();
                        suppressRetentionBlurRef.current = false;
                        void commitRetentionDraft(val);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setRetentionDraft(String(lastCommittedRetentionRef.current));
                        suppressRetentionBlurRef.current = true;
                        e.currentTarget.blur();
                        suppressRetentionBlurRef.current = false;
                      }
                    }}
                    aria-label={t('web.system.logsRetention')}
                    data-log-retention-input
                    className="w-full min-w-0 bg-transparent text-[12px] font-mono text-[#F1F6FC] sm-tabular focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                  <span className="text-[11px] font-mono text-[#7D95B3] select-none shrink-0">
                    {t('web.system.logsUnitDays')}
                  </span>
                </div>
              </div>

              <div className="space-y-1" data-log-size-limit-selector>
                <div className="flex items-center justify-between gap-1 text-[11px]">
                  <span className="font-medium text-[#95ABC6]">
                    {t('web.system.logsSizeLimit')}
                  </span>
                  <span className="font-mono text-[10px] text-[#607A99] sm-tabular">
                    {LOG_MAX_MB_MIN}–{LOG_MAX_MB_MAX}
                  </span>
                </div>
                <div className="h-[30px] px-2.5 rounded bg-[#070E1A] border border-[#2A3F5B] focus-within:border-[#38C8E8] flex items-center justify-between gap-2 transition-colors">
                  <input
                    type="number"
                    inputMode="numeric"
                    min={LOG_MAX_MB_MIN}
                    max={LOG_MAX_MB_MAX}
                    step={1}
                    value={maxMbDraft}
                    onChange={(e) => setMaxMbDraft(e.target.value)}
                    onBlur={(e) => {
                      if (suppressMaxMbBlurRef.current) {
                        suppressMaxMbBlurRef.current = false;
                        return;
                      }
                      void commitMaxMbDraft(e.currentTarget.value);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const val = e.currentTarget.value;
                        suppressMaxMbBlurRef.current = true;
                        e.currentTarget.blur();
                        suppressMaxMbBlurRef.current = false;
                        void commitMaxMbDraft(val);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setMaxMbDraft(String(lastCommittedMaxMbRef.current));
                        suppressMaxMbBlurRef.current = true;
                        e.currentTarget.blur();
                        suppressMaxMbBlurRef.current = false;
                      }
                    }}
                    aria-label={t('web.system.logsSizeLimit')}
                    data-log-size-limit-input
                    className="w-full min-w-0 bg-transparent text-[12px] font-mono text-[#F1F6FC] sm-tabular focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                  <span className="text-[11px] font-mono text-[#7D95B3] select-none shrink-0">
                    MB
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="pt-1 flex flex-wrap items-center justify-end gap-2" data-log-actions>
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
