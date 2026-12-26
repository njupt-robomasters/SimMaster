import React, { useState } from 'react';
import type { ArenaId } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import {
  ChamferPanel,
  ControlHintStrip,
  SegmentedControl,
} from '@/ui/common';
import {
  invokeLocalClientWakeup,
  notifyDesktopClientDownload,
} from '@/ui/settings/graphicsPresetUtils';
import {
  APP_BUILD_DATE,
  APP_BUILD_VERSION,
  formatCompactBrowserVersion,
} from '@/version';

export interface MainMenuPanelProps {
  /** Direct callback that opens SettingsOverlay with Stage 2 already expanded */
  onOpenSettings?: () => void;
}

interface MainMenuNavItemProps {
  title: string;
  subtitle: string;
  badge?: React.ReactNode;
  dangerHover?: boolean;
  onClick: () => void;
}

function MainMenuNavItem({
  title,
  subtitle,
  badge,
  dangerHover = false,
  onClick,
}: MainMenuNavItemProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`group relative w-full flex items-center justify-between text-left py-2.5 pr-4 cursor-pointer select-none focus:outline-none transition-all duration-200 ${
        dangerHover
          ? 'focus-visible:ring-1 focus-visible:ring-[#FF5A67]/80'
          : 'focus-visible:ring-1 focus-visible:ring-[#00D4FF]/80'
      }`}
    >
      {/* Subtle hover aura */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-200"
        style={{
          background: dangerHover
            ? 'linear-gradient(90deg, rgba(230, 57, 70, 0.16) 0%, rgba(230, 57, 70, 0.04) 56%, rgba(230, 57, 70, 0) 100%)'
            : 'linear-gradient(90deg, rgba(0, 196, 232, 0.14) 0%, rgba(0, 180, 216, 0.04) 56%, rgba(0, 180, 216, 0) 100%)',
        }}
      />

      {/* Left vertical accent bar */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 w-[2.5px] h-[34px] rounded-[1px] group-hover:w-[3.5px] group-hover:h-[44px] transition-all duration-200 ${
          dangerHover
            ? 'bg-[#5A4249]/80 group-hover:bg-[#FF4D5A] group-hover:shadow-[0_0_12px_rgba(255,77,90,0.72)]'
            : 'bg-[#466280]/80 group-hover:bg-[#00D4FF] group-hover:shadow-[0_0_12px_rgba(0,212,255,0.72)]'
        }`}
      />

      {/* Label + concise subtitle with smooth rightward shift */}
      <span className="relative z-10 min-w-0 flex-1 pl-4 transition-transform duration-200 group-hover:translate-x-1.5">
        <span
          className={`block text-[23px] font-bold leading-snug tracking-[0.04em] transition-colors truncate ${
            dangerHover
              ? 'text-[#B8C6D8] group-hover:text-[#FF6B77]'
              : 'text-[#E6EFF8] group-hover:text-white'
          }`}
        >
          {title}
        </span>
        <span
          className={`block text-[11.5px] tracking-[0.02em] transition-colors mt-0.5 truncate ${
            dangerHover
              ? 'text-[#7389A4] group-hover:text-[#FFB3BA]'
              : 'text-[#7D95B2] group-hover:text-[#B4CCE4]'
          }`}
        >
          {subtitle}
        </span>
      </span>

      {/* Optional count badge + subtle hover chevron */}
      <span className="relative z-10 flex items-center gap-2 shrink-0 pl-2">
        {badge}
        <span
          aria-hidden="true"
          className={`text-[15px] font-bold opacity-0 -translate-x-1.5 group-hover:opacity-95 group-hover:translate-x-0 transition-all duration-200 ${
            dangerHover ? 'text-[#FF5A67]' : 'text-[#00D4FF]'
          }`}
        >
          ▸
        </span>
      </span>
    </button>
  );
}

/**
 * SimMaster Web Main Menu:
 * Transparent overlay over live 3D arena, left cinematic scrim + stacked borderless hero rail,
 * top-right persistent graphics/audio chrome, bottom-right 4-arena switcher, and bottom keycap strip.
 */
export function MainMenuPanel({ onOpenSettings }: MainMenuPanelProps = {}) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

  const arenaId = useAppStore((s) => s.arenaId);
  const capabilities = useAppStore((s) => s.capabilities);
  const isEngineConnecting = useAppStore((s) => s.isEngineConnecting);
  const rooms = useAppStore((s) => s.rooms);
  const setArenaId = useAppStore((s) => s.setArenaId);
  const setScreen = useAppStore((s) => s.setScreen);
  const requestMultiplayerEntry = useAppStore((s) => s.requestMultiplayerEntry);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);

  const handleConfirmClearAllCaches = async () => {
    setClearingCache(true);
    try {
      await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: true,
      });
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
      setClearingCache(false);
      setConfirmClearCache(false);
    }
  };

  return (
    <div className="pointer-events-none relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden select-none">
      {/* Top-Right Graphics / FPS / Audio Chrome */}
      <GlobalTopChromeView showRobotPill={false} />

      {/* Left-to-Right Cinematic Scrim keeping right 3D arena crystal clear (zero backdrop-blur) */}
      <div
        aria-hidden="true"
        data-main-menu-scrim
        className="pointer-events-none absolute inset-y-0 left-0 w-[560px] max-w-[82vw]"
        style={{
          background:
            'linear-gradient(90deg, rgba(6, 10, 17, 0.94) 0%, rgba(8, 13, 22, 0.72) 58%, rgba(8, 13, 22, 0) 100%)',
        }}
      />

      {/* Subtle Top Vignette Scrim */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[84px]"
        style={{
          background: 'linear-gradient(180deg, rgba(6, 10, 17, 0.56) 0%, rgba(6, 10, 17, 0) 100%)',
        }}
      />

      {/* Main Content Grid (Hero Rail Left + Live Arena Switcher Bottom-Right) */}
      <div className="relative z-10 flex-1 min-h-0 flex items-stretch justify-between">
        {/* LEFT FLOATING HERO NAVIGATION RAIL */}
        <aside className="pointer-events-auto w-full max-w-[448px] flex flex-col justify-between pl-8 sm:pl-[52px] pr-6 pt-8 sm:pt-[42px] pb-5">
          {/* Top Brand Identity + Slogan */}
          <div className="space-y-3">
            <div className="flex items-stretch gap-3.5">
              {/* Crisp luminous crimson-to-gold vertical brand bar */}
              <div
                aria-hidden="true"
                className="w-[4px] rounded-[1px] shrink-0 my-0.5"
                style={{
                  background: 'linear-gradient(180deg, #FF3B48 0%, #E63946 58%, #F4A261 100%)',
                  boxShadow: '0 0 14px rgba(230, 57, 70, 0.42)',
                }}
              />
              <div className="min-w-0">
                <span
                  className="inline-block text-[17px] sm:text-[18px] font-black italic uppercase tracking-[0.16em] leading-none bg-gradient-to-b from-[#FFFFFF] via-[#E5EFF9] to-[#9AB2CA] bg-clip-text text-transparent pr-1"
                  style={{
                    filter: 'drop-shadow(0 1px 6px rgba(180, 215, 245, 0.18))',
                  }}
                >
                  ROBOMASTER
                </span>
                <h1 className="text-[48px] sm:text-[54px] font-black leading-[1.02] tracking-[0.03em] text-[#F5F9FD] mt-0.5">
                  SimMaster
                </h1>
              </div>
            </div>

            <p className="text-[14px] font-medium tracking-[0.02em] text-[#B4C9E0]/92 pl-0.5">
              {t('mainMenu.StillBuildingYourRobotRun7')}
            </p>
          </div>

          {/* Center Stacked Borderless Navigation */}
          <nav aria-label="Main Menu" className="my-auto py-4 flex flex-col gap-2">
            <MainMenuNavItem
              title={isEn ? 'Start Match' : '开始比赛'}
              subtitle={isEn ? 'Pick arena · Solo or host room' : '选择赛场 · 单机或开房'}
              onClick={() => setScreen('solo-setup')}
            />

            <MainMenuNavItem
              title={isEn ? 'Join Match' : '加入比赛'}
              subtitle={isEn ? 'Room code · LAN · Public' : '房间号直连 · 局域网 · 公网'}
              badge={
                rooms.length > 0 ? (
                  <span className="px-1.5 py-0.5 text-[10.5px] sm-mono bg-[#00B4D8]/16 border border-[#00B4D8]/45 text-[#8CE7FB]">
                    {rooms.length}
                  </span>
                ) : undefined
              }
              onClick={requestMultiplayerEntry}
            />

            <div
              aria-hidden="true"
              className="h-px my-2 mr-14"
              style={{
                background:
                  'linear-gradient(90deg, rgba(64, 96, 132, 0.65) 0%, rgba(40, 61, 88, 0.35) 60%, rgba(40, 61, 88, 0) 100%)',
              }}
            />

            <MainMenuNavItem
              title={t('mainMenu.Settings')}
              subtitle={isEn ? 'Language · Identity · Assets · Logs' : '语言 · 身份 · 资产 · 日志'}
              onClick={() => {
                if (onOpenSettings) {
                  onOpenSettings();
                } else {
                  setSettingsTab('system');
                  openOverlay('settings');
                }
              }}
            />

            {/* Last-position Red-Hover Clear All Caches (hard-protects private key & UID) */}
            {!confirmClearCache ? (
              <MainMenuNavItem
                dangerHover
                title={isEn ? 'Clear Cache' : '清空缓存'}
                subtitle={
                  isEn
                    ? 'Clear offline cache & reload, keeps identity key'
                    : '清空离线缓存并刷新，保留身份密钥'
                }
                onClick={() => setConfirmClearCache(true)}
              />
            ) : (
              <div
                className="pl-3.5 pr-3 py-2.5 rounded-[3px] bg-[#1E0D14]/88 border border-[#E63946]/65 space-y-2"
                data-main-menu-clear-cache-confirm
              >
                <div className="text-[11.5px] leading-snug text-[#FFD4D8]">
                  {isEn
                    ? 'Clear all cached assets & temporary data and reload? Your identity private key & UID are protected.'
                    : '确认清空全部离线资产与网页缓存并刷新？您的本机身份私钥与 UID 将自动保留。'}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={() => void handleConfirmClearAllCaches()}
                    className="px-3 py-1 rounded-[2px] bg-[#E63946] hover:bg-[#F04956] text-[11px] font-bold text-white cursor-pointer disabled:opacity-60"
                  >
                    {clearingCache
                      ? isEn
                        ? 'Clearing…'
                        : '清理中…'
                      : isEn
                        ? 'Confirm Clear & Reload'
                        : '确认清空并刷新'}
                  </button>
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={() => setConfirmClearCache(false)}
                    className="px-2.5 py-1 rounded-[2px] bg-[#152235] hover:bg-[#1E304A] border border-[#324B6B] text-[11px] text-[#C4D6E8] cursor-pointer"
                  >
                    {isEn ? 'Cancel' : '取消'}
                  </button>
                </div>
              </div>
            )}

            {/* Restrained dark desktop companion status strip */}
            <div className="pt-4 pl-0.5">
              {capabilities.localEngineConnected ? (
                <div
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-[4px] bg-[#0B1320]/70 border border-[#243B52]/80 text-[11.5px] text-[#BDD3E8]"
                  style={{ boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.05)' }}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-[#2ECC71] shadow-[0_0_6px_rgba(46,204,113,0.75)]" />
                  <span>{isEn ? 'Desktop App' : '桌面端'}</span>
                  <span className="text-[10.5px] text-[#7FE8AE]">
                    {capabilities.isElectronShell
                      ? isEn
                        ? 'Ready'
                        : '已就绪'
                      : isEn
                        ? 'Connected'
                        : '已连接'}
                  </span>
                </div>
              ) : (
                <div
                  className="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-[4px] bg-[#0A111D]/72 border border-[#23364D]/85 text-[11.5px] text-[#8DA6C2]"
                  style={{ boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.04)' }}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      isEngineConnecting
                        ? 'bg-[#00D4FF] animate-pulse shadow-[0_0_6px_rgba(0,212,255,0.8)]'
                        : 'bg-[#59728E]'
                    }`}
                  />
                  <span>
                    {isEngineConnecting
                      ? isEn
                        ? 'Connecting Desktop App…'
                        : '桌面端连接中…'
                      : isEn
                        ? 'Desktop App'
                        : '桌面端'}
                  </span>
                  {!isEngineConnecting && (
                    <>
                      <span aria-hidden="true" className="h-3 w-px bg-[#28405B]" />
                      <button
                        type="button"
                        onClick={() => invokeLocalClientWakeup(commands, pushToast, isEn)}
                        className="text-[11px] font-semibold text-[#7CE6FC] hover:text-white transition-colors cursor-pointer"
                      >
                        {isEn ? 'Open Desktop' : '切换至桌面端'}
                      </button>
                      <span aria-hidden="true" className="text-[#3C5675]">·</span>
                      <button
                        type="button"
                        onClick={() => notifyDesktopClientDownload(pushToast, isEn)}
                        className="text-[11px] font-semibold text-[#9EB8D4] hover:text-white transition-colors cursor-pointer"
                      >
                        {isEn ? 'Download' : '下载桌面端'}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </nav>

          {/* Bottom-Left Diagnostics Stamp (Version · Build Time · Browser) */}
          <div
            className="flex flex-nowrap items-center gap-x-2.5 pl-0.5 sm-mono text-[12px] leading-tight text-[#7D95B2] whitespace-nowrap"
            data-app-version
          >
            <span>
              <span className="text-[#6F88A6] mr-1">{isEn ? 'Version' : '软件版本'}</span>
              <span className="font-semibold text-[#D6E7F7]">{APP_BUILD_VERSION}</span>
            </span>
            {APP_BUILD_DATE && (
              <>
                <span aria-hidden="true" className="text-[#3C5675]">·</span>
                <span data-app-build-date>
                  <span className="text-[#6F88A6] mr-1">{isEn ? 'Built' : '编译时间'}</span>
                  <span className="text-[#95ABC6]">{APP_BUILD_DATE}</span>
                </span>
              </>
            )}
            <span aria-hidden="true" className="text-[#3C5675]">·</span>
            <span data-app-browser>
              <span className="text-[#6F88A6] mr-1">{isEn ? 'Browser' : '浏览器'}</span>
              <span className="text-[#8DA6C2]">{formatCompactBrowserVersion()}</span>
            </span>
          </div>
        </aside>

        {/* BOTTOM-RIGHT: Live 3D Background Arena Switcher */}
        <div className="pointer-events-auto self-end pr-[22px] pb-[18px] hidden sm:block">
          <ChamferPanel
            accent="cyan"
            cutSize={8}
            surfaceColor="rgba(10, 17, 29, 0.80)"
            borderColor="#324B6B"
            bodyClassName="p-1.5"
          >
            <SegmentedControl<ArenaId>
              value={arenaId}
              size="sm"
              className="w-[364px]"
              fullWidth
              options={[
                { value: 'rmuc2027_7v7', label: '7V7' },
                { value: 'rmul2027_3v3', label: '3V3' },
                { value: 'rmul2027_1v1', label: '1V1' },
                { value: 'lab_flat', label: isEn ? 'Flat' : '平地' },
              ]}
              onChange={(nextArena) => setArenaId(nextArena)}
            />
          </ChamferPanel>
        </div>
      </div>

      {/* Persistent Bottom Tactical Keycap Bar */}
      <ControlHintStrip context="menu" />
    </div>
  );
}
