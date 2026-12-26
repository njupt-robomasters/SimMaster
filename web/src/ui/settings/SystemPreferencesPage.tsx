import React, { useState } from 'react';
import { Check, Copy, Download, FileText, Globe, KeyRound, Trash2, Wifi, Zap } from 'lucide-react';
import type { LogLevel } from '@/contracts';
import type { LanguagePreference } from '@/i18n';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from '@/ui/arena/arenaTheme';
import { ControlHintStrip, PageBreadcrumbBar } from '@/ui/common';
import { AssetCacheInspector } from '@/ui/panels/AssetCacheInspector';
import {
  formatByteSize,
  invokeLocalClientWakeup,
  notifyDesktopClientDownload,
} from './graphicsPresetUtils';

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

const CARD_SURFACE = 'rgba(12, 20, 33, 0.84)';
const CARD_BORDER = '#2B405A';

export interface SystemPreferencesPageProps {
  onClose: () => void;
}

/**
 * Clean Standalone System Preferences Page (opened from Main Menu `系统设置`).
 * Contains ONLY Language, Player Identity Key, Offline Assets, Offline Logs,
 * and a compact Local Engine card. Graphics & Audio live in top-right chrome.
 */
export function SystemPreferencesPage({ onClose }: SystemPreferencesPageProps) {
  const language = useAppStore((s) => s.language);
  const setLanguage = useAppStore((s) => s.setLanguage);
  const identity = useAppStore((s) => s.identity);
  const capabilities = useAppStore((s) => s.capabilities);
  const lanWebServerStatus = useAppStore((s) => s.lanWebServerStatus);
  const logLevel = useAppStore((s) => s.logLevel);
  const setLogLevel = useAppStore((s) => s.setLogLevel);
  const logStats = useAppStore((s) => s.logStats);
  const setLogStats = useAppStore((s) => s.setLogStats);
  const assetCacheSummary = useAppStore((s) => s.assetCacheSummary);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const [copiedUid, setCopiedUid] = useState(false);
  const [exportingLogs, setExportingLogs] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [clearingAllCaches, setClearingAllCaches] = useState(false);

  const handleCopyText = async (text: string, toastMsg: string, markUid = false) => {
    try {
      await navigator.clipboard.writeText(text);
      if (markUid) {
        setCopiedUid(true);
        window.setTimeout(() => setCopiedUid(false), 1500);
      }
      pushToast('success', toastMsg);
    } catch {
      pushToast('info', text);
    }
  };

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
      className="fixed inset-0 z-40 flex flex-col justify-between text-[#F0F4F8] overflow-hidden select-none backdrop-blur-md"
      style={{
        background:
          'linear-gradient(100deg, rgba(6, 10, 17, 0.90) 0%, rgba(7, 12, 21, 0.84) 54%, rgba(6, 10, 17, 0.89) 100%)',
      }}
      data-system-preferences-page
      data-settings-overlay
    >
      <GlobalTopChromeView showRobotPill={false} />

      <div className="flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-6 pb-4 max-w-[1160px] w-full mx-auto">
        <PageBreadcrumbBar
          breadcrumbTrail="SimMaster  /  系统设置"
          pageTitle="系统设置"
          backLabel="返回"
          showBackButton
          onBack={onClose}
          className="mb-5 shrink-0"
        />

        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[0.88fr_1.12fr] gap-5 overflow-hidden">
          {/* LEFT COLUMN: Language, Identity, Offline Logs, Compact Engine */}
          <div className="min-h-0 overflow-y-auto sm-scroll pr-1 space-y-4">
            {/* 1. 界面语言 */}
            <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue} surfaceColor={CARD_SURFACE} borderColor={CARD_BORDER} className="p-4 space-y-2.5">
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-[#7CE6FC]" />
                <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">界面语言</h2>
              </div>
              <NativeSegmentedSelector<LanguagePreference> height={30} value={language} options={LANGUAGE_OPTIONS} onChange={setLanguage} />
            </ArenaChamferFrame>

            {/* 2. 选手身份密钥 */}
            <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.amber} surfaceColor={CARD_SURFACE} borderColor={CARD_BORDER} className="p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="w-4 h-4 text-[#F4C461]" />
                  <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">选手身份密钥</h2>
                </div>
                <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" onClick={() => openOverlay('identityModal')} data-open-identity-modal-btn>
                  管理 / 导入 / 导出密钥
                </TacticalActionBtn>
              </div>
              {identity ? (
                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-[4px] bg-[#070B12]/80 border border-[#243850]">
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-[12.5px] font-semibold text-white truncate">
                      {identity.displayName}{' '}
                      <span className="font-mono text-[10px] text-[#7CE6FC]">({identity.algorithm})</span>
                    </div>
                    <div className="font-mono text-[11.5px] text-[#36D97C] truncate">{identity.publicPlayerId}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyText(identity.publicPlayerId, '已复制公开选手 UID', true)}
                    className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded bg-[#152538] hover:bg-[#1D324B] border border-[#324E70] text-[10.5px] text-[#DCE8F5] cursor-pointer"
                  >
                    {copiedUid ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
                    复制 UID
                  </button>
                </div>
              ) : (
                <div className="text-[11.5px] text-[#8DA6C2]">
                  尚未配置本机身份密钥，点击右侧按钮创建、导入或导出 PEM 密钥。
                </div>
              )}
            </ArenaChamferFrame>

            {/* 4. 离线日志 */}
            <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor="#38C8E8" surfaceColor={CARD_SURFACE} borderColor={CARD_BORDER} className="p-4 space-y-3" data-system-offline-logs>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FileText className="w-4 h-4 text-[#7CE6FC]" />
                  <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">离线日志</h2>
                </div>
                <div className="flex items-center gap-2">
                  <TacticalActionBtn variant="primary" className="py-1 px-2.5 text-[11px]" disabled={exportingLogs} onClick={() => void handleExportLogs()} data-export-logs-btn>
                    <Download className="w-3 h-3" />
                    <span>{exportingLogs ? '打包中…' : '导出诊断包 (ZIP)'}</span>
                  </TacticalActionBtn>
                  <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" disabled={clearingLogs} onClick={() => void handleClearLogs()} data-clear-logs-btn>
                    <Trash2 className="w-3 h-3" />
                    <span>清空日志</span>
                  </TacticalActionBtn>
                </div>
              </div>
              <NativeSegmentedSelector<LogLevel> height={28} value={logLevel} options={LOG_LEVEL_OPTIONS} onChange={setLogLevel} />
              <div className="grid grid-cols-3 gap-2 font-mono text-[10.8px]">
                <div className="px-2.5 py-1.5 rounded bg-[#070B12]/80 border border-[#22354D]">
                  <div className="text-[#7A93B0]">本地日志条数</div>
                  <div className="text-[#DCE8F5] font-semibold" data-log-record-count>{logStats?.totalRecords ?? 0}</div>
                </div>
                <div className="px-2.5 py-1.5 rounded bg-[#070B12]/80 border border-[#22354D]">
                  <div className="text-[#7A93B0]">占用空间</div>
                  <div className="text-[#7CE6FC] font-semibold">{logStats ? formatByteSize(logStats.estimatedBytes) : '0 B'}</div>
                </div>
                <div className="px-2.5 py-1.5 rounded bg-[#070B12]/80 border border-[#22354D]">
                  <div className="text-[#7A93B0]">保留周期</div>
                  <div className="text-[#DCE8F5] font-semibold">{logStats ? `${logStats.retentionDays} 天` : '7 天'}</div>
                </div>
              </div>
            </ArenaChamferFrame>

            {/* 5. Compact Local Engine / LAN Share */}
            <ArenaChamferFrame
              cutSize={10}
              accentEdge="left"
              accentColor={capabilities.localEngineConnected ? SM_THEME.greenBright : '#4A6584'}
              surfaceColor={CARD_SURFACE}
              borderColor={CARD_BORDER}
              className="px-4 py-3 space-y-2"
            >
              {capabilities.localEngineConnected ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[#F1F6FC]">
                      <Wifi className="w-3.5 h-3.5 text-[#36D97C]" />
                      <span>{capabilities.isElectronShell ? '桌面端已就绪' : '桌面端已连接'}</span>
                    </div>
                    <span className="px-1.5 py-0.5 rounded bg-[#14382A] border border-[#2ECC71]/50 font-mono text-[10px] text-[#7FE8AE]">ONLINE</span>
                  </div>
                  <TacticalToggleSwitch
                    compact
                    title={`局域网网页共享 (端口 ${lanWebServerStatus.port})`}
                    description={lanWebServerStatus.urls.length > 0 ? lanWebServerStatus.urls.join(' · ') : '同局域网设备可通过浏览器直连访问'}
                    disabled={!capabilities.canHostLanWebServer}
                    checked={lanWebServerStatus.enabled}
                    onChange={(enabled) => void commands.toggleLanWebServer?.(enabled)}
                  />
                </>
              ) : (
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[12px] text-[#95ABC6]">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#59728E] shrink-0" />
                    <span>桌面端未启动</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => invokeLocalClientWakeup(commands, pushToast)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#14273C] hover:bg-[#1B3450] border border-[#325275] text-[11px] font-semibold text-[#7CE6FC] cursor-pointer"
                    >
                      <Zap className="w-3 h-3" />打开桌面端
                    </button>
                    <button
                      type="button"
                      onClick={() => notifyDesktopClientDownload(pushToast)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#101A2A] hover:bg-[#18283E] border border-[#2B405A] text-[11px] font-semibold text-[#B5CBE0] cursor-pointer"
                    >
                      <Download className="w-3 h-3" />下载
                    </button>
                  </div>
                </div>
              )}
            </ArenaChamferFrame>
          </div>

          {/* RIGHT COLUMN: 3. Recursive Indented Offline Asset Tree */}
          <div className="min-h-0 flex flex-col overflow-hidden">
            <AssetCacheInspector
              assetCacheSummary={assetCacheSummary}
              clearingAllCaches={clearingAllCaches}
              onRefreshManifest={() => void commands.refreshAssetManifest?.()}
              onClearAssetCache={() => void commands.clearAssetCache?.()}
              onClearAllWebCaches={() => void handleClearAllWebCaches()}
              onCopyUrl={(url) => void handleCopyText(url, '已复制资产下载地址')}
            />
          </div>
        </div>
      </div>

      <ControlHintStrip context="system" onOpenMenu={onClose} />
    </div>
  );
}
